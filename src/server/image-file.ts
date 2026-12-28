// An image file on this machine, as the page loads it through
// /api/filesystem/read, and the size of the picture in it.

import { closeSync, openSync, readSync } from "node:fs";
import type { ChatPicture } from "@/types";

/** A larger image is not served. */
export const IMAGE_FILE_MAX_BYTES = 25 * 1024 * 1024;

/** How much of a file is read for its size. A JPEG gives its own after its
 *  metadata, which can hold a thumbnail and a colour profile. */
const HEAD_BYTES = 512 * 1024;

export type ImageSize = Pick<ChatPicture, "width" | "height">;

/** The address the page loads an image file from. It says which version of the
 *  file it is for, so the route can let the browser keep it. */
export function imageFileUrl(file: string, mtimeMs: number): string {
  return `/api/filesystem/read?path=${encodeURIComponent(file)}&raw=true&t=${mtimeMs}`;
}

/** The size of the picture in `file`, which is `bytes` long, or null when it
 *  holds none the chat can show. Throws when the file cannot be read. */
export function readImageSize(file: string, bytes: number): ImageSize | null {
  const head = Buffer.alloc(Math.min(bytes, HEAD_BYTES));
  const fd = openSync(file, "r");
  try {
    const read = head.subarray(0, readSync(fd, head, 0, head.length, 0));
    return /\.svg$/i.test(file) ? svgSize(read.toString("utf8")) : rasterSize(read);
  } finally {
    closeSync(fd);
  }
}

/** The size a PNG, JPEG, GIF or WebP gives at its start. Told by what is in it,
 *  as browsers do: a screenshot is often saved under another type's name. */
export function rasterSize(head: Buffer): ImageSize | null {
  const size = pngSize(head) ?? gifSize(head) ?? webpSize(head) ?? jpegSize(head);
  return size && size.width > 0 && size.height > 0 ? size : null;
}

function pngSize(head: Buffer): ImageSize | null {
  if (head.length < 24 || head.toString("latin1", 0, 8) !== "\x89PNG\r\n\x1a\n") return null;
  return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
}

function gifSize(head: Buffer): ImageSize | null {
  if (head.length < 10 || !/^GIF8[79]a$/.test(head.toString("latin1", 0, 6))) return null;
  return { width: head.readUInt16LE(6), height: head.readUInt16LE(8) };
}

function webpSize(head: Buffer): ImageSize | null {
  if (head.length < 30 || head.toString("latin1", 0, 4) !== "RIFF" || head.toString("latin1", 8, 12) !== "WEBP") return null;
  switch (head.toString("latin1", 12, 16)) {
    case "VP8X": // extended: 24 bits each, less one
      return { width: head.readUIntLE(24, 3) + 1, height: head.readUIntLE(27, 3) + 1 };
    case "VP8L": {
      // lossless: 14 bits each, less one
      const bits = head.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    case "VP8 ": // lossy: 14 bits each
      return { width: head.readUInt16LE(26) & 0x3fff, height: head.readUInt16LE(28) & 0x3fff };
    default:
      return null;
  }
}

function jpegSize(head: Buffer): ImageSize | null {
  if (head.length < 4 || head.readUInt16BE(0) !== 0xffd8) return null;
  // A run of segments, each a marker and its length. The size is in the frame
  // header, SOF0 to SOF15, a range the DHT, JPG and DAC markers also fall in.
  for (let at = 2; at + 9 <= head.length && head[at] === 0xff; at += 2 + head.readUInt16BE(at + 2)) {
    const marker = head[at + 1];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: head.readUInt16BE(at + 5), width: head.readUInt16BE(at + 7) };
    }
  }
  return null;
}

/** An SVG's own width and height, else those of the viewBox it is drawn in.
 *  One with neither is the size a browser gives it. */
export function svgSize(text: string): ImageSize | null {
  const tag = /<svg\b[^>]*>/i.exec(text)?.[0];
  if (!tag) return null;
  const attribute = (name: string) => new RegExp(`\\s${name}\\s*=\\s*["']\\s*([^"']*?)\\s*["']`, "i").exec(tag)?.[1] ?? "";
  // Pixels only: a percentage or a length in cm says nothing without the page.
  const pixels = (name: string) => Number(attribute(name).replace(/px$/i, "")) || 0;
  const [, , boxWidth, boxHeight] = attribute("viewBox")
    .split(/[\s,]+/)
    .map(Number);
  const ratio = boxWidth > 0 && boxHeight > 0 ? boxWidth / boxHeight : 0;
  const width = pixels("width");
  const height = pixels("height");
  if (width > 0 && height > 0) return { width, height };
  if (!ratio) return { width: 300, height: 150 };
  if (width > 0) return { width, height: width / ratio };
  if (height > 0) return { width: height * ratio, height };
  return { width: boxWidth, height: boxHeight };
}
