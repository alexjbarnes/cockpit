// The picture files an agent's message names, found on disk for the chat to
// show (CK-140). Each is given an address the page loads it from and its size,
// so the page leaves room for it: a picture taking its space only once it has
// loaded would push the end of the chat out of view.
//
// This runs as a transcript is read, over every message that names an image
// file, so it costs one stat for each file and reads the file itself only once
// for each version of it.

import { statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isPicturePath, picturePaths, unescapePath, wordsIn } from "@/lib/chat-pictures";
import type { ChatMessage, ChatPicture } from "@/types";
import { IMAGE_FILE_MAX_BYTES, type ImageSize, imageFileUrl, readImageSize } from "./image-file";

/** The most pictures one message shows. A round of screenshots fits, and a
 *  listing of a folder of photos does not fill the chat. */
export const MAX_PICTURES = 50;

/** Sizes already read, by file, each good for one version of it. */
const sizes = new Map<string, { version: string; size: ImageSize | null }>();
const MAX_SIZES = 2000;

/** The most folders one message's file names are looked for in. */
const MAX_FOLDERS = 10;

/** Where a path in a message leads, trying a relative one from each of
 *  `folders` in turn. Nowhere for a web address. */
function filesAt(written: string, folders: () => string[]): string[] {
  if (/^file:\/\//i.test(written)) {
    try {
      return [fileURLToPath(written)];
    } catch {
      return [];
    }
  }
  if (/^[a-z][a-z0-9+.-]+:/i.test(written)) return [];
  if (written.startsWith("~/")) return [path.join(homedir(), written.slice(2))];
  if (path.isAbsolute(written)) return [written];
  return folders().map((folder) => path.join(folder, written));
}

function isFolder(file: string): boolean {
  try {
    return statSync(file, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch {
    return false;
  }
}

/** Where to look for the file names in `markdown`: the folders it names, as in
 *  "in /tmp/shots: a.png, b.png", then `cwd`, where the agent was working. */
function foldersFor(markdown: string, cwd: string | undefined): string[] {
  const here = cwd ? [cwd] : [];
  const named = wordsIn(markdown)
    .filter((word) => /^~?\/.|.\/$/.test(word) && !isPicturePath(word))
    .flatMap((word) => filesAt(word, () => here));
  const folders: string[] = [];
  for (const folder of new Set(named)) {
    if (isFolder(folder)) folders.push(folder);
    if (folders.length === MAX_FOLDERS) break;
  }
  return [...folders, ...here];
}

function pictureFile(file: string): ChatPicture | undefined {
  try {
    const info = statSync(file, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size > IMAGE_FILE_MAX_BYTES) return undefined;
    const version = `${info.mtimeMs}:${info.size}`;
    let known = sizes.get(file);
    if (known?.version !== version) {
      known = { version, size: readImageSize(file, info.size) };
      if (sizes.size >= MAX_SIZES) sizes.clear();
      sizes.set(file, known);
    }
    return known.size ? { url: imageFileUrl(file, info.mtimeMs), ...known.size } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The pictures that `markdown`, written by an agent working in `cwd`, names
 * and that are there to show, by the path as it is written. Undefined when
 * there are none.
 */
export function findPictures(markdown: string, cwd?: string): Record<string, ChatPicture> | undefined {
  const pictures: Record<string, ChatPicture> = {};
  let count = 0;
  let folders: string[] | undefined;
  const lookIn = () => {
    folders ??= foldersFor(markdown, cwd);
    return folders;
  };
  for (const written of picturePaths(markdown)) {
    for (const file of filesAt(written, lookIn)) {
      const picture = pictureFile(file) ?? (file.includes("%") ? pictureFile(unescapePath(file)) : undefined);
      if (!picture) continue;
      pictures[written] = picture;
      count++;
      break;
    }
    if (count === MAX_PICTURES) break;
  }
  return count > 0 ? pictures : undefined;
}

/** `message` with the pictures its text names. */
export function withPictures(message: ChatMessage, cwd?: string): ChatMessage {
  const pictures = findPictures(message.content, cwd);
  return pictures ? { ...message, pictures } : message;
}
