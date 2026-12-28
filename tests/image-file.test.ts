// The size of a picture, read from the start of its file, and the address the
// page loads it from. The samples are 37 by 23 images Chromium encoded.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { imageFileUrl, rasterSize, readImageSize, svgSize } from "@/server/image-file";

const bytes = (base64: string) => Buffer.from(base64, "base64");

const PNG = bytes(
  "iVBORw0KGgoAAAANSUhEUgAAACUAAAAXCAYAAACMLIalAAAAaUlEQVR4AeySwQkAIAwDi3O4hTs5h09ncD730AUEj+KjQoT8Uptem0pfK5qSBXwKRZfyD6k6m91Ep/b4/iHlme5ljUhRmiIlUpQA9R1vauRmN9EGHt8xlOejlzUKRWmKlEhRAtQX8qY2AAAA//+a/d3AAAAABklEQVQDAHZ6f+ygS7LCAAAAAElFTkSuQmCC",
);
const GIF = bytes("R0lGODlhJQAXAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7");
const WEBP_LOSSY = bytes(
  "UklGRmIAAABXRUJQVlA4IFYAAADQAwCdASolABcAPtFmrFEoJaQipWgBABoJZADMwoAngDeVQGtdV9AA/hMf+qTM2c8iM0lC3dpuUZmugzoS/+aRDsiyz30NJq8yyQ9RqLabFEFTlAAAAA==",
);
const WEBP_LOSSLESS = bytes("UklGRjYAAABXRUJQVlA4TCkAAAAvJIAFAA9wRPLPmB3wf/6DBwTZNjW7v8VxnhNE9H8eAAAANFcAALCPAAA=");
/** The extended form a picture with transparency or a colour profile takes:
 *  only its header, with the canvas size less one in 24 bits each. */
const WEBP_EXTENDED = Buffer.concat([
  Buffer.from("RIFF\x16\0\0\0WEBPVP8X\x0a\0\0\0\x10\0\0\0", "latin1"),
  Buffer.from([36, 0, 0, 22, 0, 0]),
]);

/** A JPEG up to its frame header, with `metadata` bytes of it first. */
function jpeg(metadata: number, frame = 0xc0): Buffer {
  const segments: Buffer[] = [Buffer.from([0xff, 0xd8])];
  for (let left = metadata; left > 0; left -= 65_000) {
    const body = Buffer.alloc(Math.min(left, 65_000), 7);
    segments.push(Buffer.from([0xff, 0xe1, (body.length + 2) >> 8, (body.length + 2) & 0xff]), body);
  }
  // A Huffman table's marker falls in the frame headers' range and is not one.
  segments.push(Buffer.from([0xff, 0xc4, 0, 5, 1, 2, 3]));
  segments.push(Buffer.from([0xff, frame, 0, 11, 8, 0, 23, 0, 37, 1, 1, 0x11, 0]));
  return Buffer.concat(segments);
}

describe("rasterSize", () => {
  it.each([
    ["a PNG", PNG],
    ["a GIF", GIF],
    ["a lossy WebP", WEBP_LOSSY],
    ["a lossless WebP", WEBP_LOSSLESS],
    ["an extended WebP", WEBP_EXTENDED],
    ["a JPEG", jpeg(0)],
    ["a progressive JPEG", jpeg(0, 0xc2)],
    ["a JPEG after its metadata", jpeg(200_000)],
  ])("reads the size of %s", (_name, image) => {
    expect(rasterSize(image)).toEqual({ width: 37, height: 23 });
  });

  it("finds none in a file that is not a picture, or is cut short", () => {
    expect(rasterSize(Buffer.alloc(0))).toBeNull();
    expect(rasterSize(Buffer.from("<!DOCTYPE html><html><body>404: Not Found</body></html>"))).toBeNull();
    expect(rasterSize(PNG.subarray(0, 20))).toBeNull();
    expect(rasterSize(jpeg(0).subarray(0, 8))).toBeNull();
    expect(rasterSize(Buffer.from(`RIFF0000WEBPJUNK${"0".repeat(20)}`))).toBeNull();
  });

  it("finds none in a picture of no size", () => {
    const empty = Buffer.from(PNG);
    empty.writeUInt32BE(0, 16);
    expect(rasterSize(empty)).toBeNull();
  });
});

describe("svgSize", () => {
  it.each([
    ["its width and height", '<svg xmlns="x" width="120" height="80px" viewBox="0 0 12 8">', { width: 120, height: 80 }],
    ["its viewBox", "<?xml version='1.0'?>\n<svg viewBox='0 0 640 480' xmlns='x'>", { width: 640, height: 480 }],
    ["the height its viewBox gives a width", '<svg width="100" viewBox="0,0,200,50">', { width: 100, height: 25 }],
    ["the width its viewBox gives a height", '<svg height="100" viewBox="0 0 200 50">', { width: 400, height: 100 }],
    ["its viewBox, when it fills the page", '<svg width="100%" height="100%" viewBox="0 0 24 24">', { width: 24, height: 24 }],
    ["what a browser gives one that says nothing", "<svg>", { width: 300, height: 150 }],
    ["not a stroke's width", '<svg stroke-width="3" viewBox="0 0 24 12">', { width: 24, height: 12 }],
  ])("reads %s", (_name, text, size) => {
    expect(svgSize(text)).toEqual(size);
  });

  it("finds none in other text", () => {
    expect(svgSize("<p>svg</p>")).toBeNull();
  });
});

describe("readImageSize", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "cockpit-image-file-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const size = (name: string, content: Buffer | string) => {
    const file = path.join(dir, name);
    writeFileSync(file, content);
    return readImageSize(file, Buffer.byteLength(content));
  };

  it("goes by what is in the file, not the type its name gives", () => {
    expect(size("shot.png", jpeg(0))).toEqual({ width: 37, height: 23 });
    expect(size("shot.jpg", PNG)).toEqual({ width: 37, height: 23 });
  });

  it("takes an SVG only from a file named as one, which is how it is served", () => {
    expect(size("logo.svg", '<svg viewBox="0 0 8 4">')).toEqual({ width: 8, height: 4 });
    expect(size("page.png", '<html><svg viewBox="0 0 8 4"></svg></html>')).toBeNull();
    expect(size("logo2.svg", PNG)).toBeNull();
  });

  it("finds none in an empty file", () => {
    expect(size("empty.png", "")).toBeNull();
  });
});

describe("imageFileUrl", () => {
  it("names the file and the version it is for", () => {
    expect(imageFileUrl("/tmp/my shots/a&b.png", 1797184591051.25)).toBe(
      "/api/filesystem/read?path=%2Ftmp%2Fmy%20shots%2Fa%26b.png&raw=true&t=1797184591051.25",
    );
  });
});
