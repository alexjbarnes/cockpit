// Finding the picture files an agent's message names: the paths in its text,
// and which of them are there to show (CK-140).
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pathsInText, picturePaths, unescapePath } from "@/lib/chat-pictures";
import { findPictures, MAX_PICTURES, withPictures } from "@/server/chat-pictures";
import * as imageFile from "@/server/image-file";
import type { ChatMessage } from "@/types";

/** The start of a PNG of this size: all that is read of one. */
function png(width: number, height: number): Buffer {
  const head = Buffer.alloc(33);
  head.write("\x89PNG\r\n\x1a\n\0\0\0\rIHDR", "latin1");
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return head;
}

describe("pathsInText", () => {
  it("finds a path among words and punctuation", () => {
    expect(pathsInText("Saved to /tmp/a.png.")).toEqual(["/tmp/a.png"]);
    expect(pathsInText('See (/tmp/a.png), "shots/b.JPG"; then ~/c.webp!')).toEqual(["/tmp/a.png", "shots/b.JPG", "~/c.webp"]);
    expect(pathsInText("“/tmp/a.gif” and out=/tmp/b.svg")).toEqual(["/tmp/a.gif", "/tmp/b.svg"]);
  });

  it("leaves other files, and what only looks like an image's name", () => {
    expect(pathsInText("/tmp/a.png.bak /tmp/a.ts a.pngs .png /tmp/.png and a png")).toEqual([]);
  });
});

describe("picturePaths", () => {
  it("finds a path however Markdown writes it", () => {
    const markdown = [
      "Plain /tmp/plain.png, `/tmp/span.png` and **/tmp/bold.png**.",
      "![Phone](/tmp/image.png) [the shot](shots/link.jpg)",
      "",
      "| a | /tmp/cell.gif |",
      "",
      "```",
      "/tmp/fenced.webp",
      "```",
    ].join("\n");
    expect(picturePaths(markdown).sort()).toEqual([
      "/tmp/bold.png",
      "/tmp/cell.gif",
      "/tmp/fenced.webp",
      "/tmp/image.png",
      "/tmp/plain.png",
      "/tmp/span.png",
      "shots/link.jpg",
    ]);
  });

  it("finds a path with spaces or brackets where the Markdown marks its end", () => {
    const found = picturePaths("`/tmp/my shots/a (1).png` ![](</tmp/my shots/b.png>) ![](/tmp/c(1).png) ``/tmp/d e.png``");
    expect(found).toEqual(expect.arrayContaining(["/tmp/my shots/a (1).png", "/tmp/my shots/b.png", "/tmp/c(1).png", "/tmp/d e.png"]));
  });

  it("finds nothing in text without one", () => {
    expect(picturePaths("Nothing to see: `npm run build` passes.")).toEqual([]);
  });

  it("reads a long message quickly", () => {
    const start = performance.now();
    picturePaths("`".repeat(20_000));
    picturePaths("](".repeat(20_000));
    picturePaths("](((((".repeat(10_000));
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe("unescapePath", () => {
  it("reads percent escapes, and leaves a name that only holds a percent sign", () => {
    expect(unescapePath("/tmp/my%20shot.png")).toBe("/tmp/my shot.png");
    expect(unescapePath("/tmp/100%.png")).toBe("/tmp/100%.png");
  });
});

describe("findPictures", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "cockpit-chat-pictures-"));
    mkdirSync(path.join(dir, "shots"));
    writeFileSync(path.join(dir, "shots", "phone.png"), png(390, 844));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  const phone = () => path.join(dir, "shots", "phone.png");

  it("gives a picture's address and size, by the path as it is written", () => {
    const found = findPictures(`Saved \`${phone()}\`.`);
    expect(found).toEqual({
      [phone()]: { url: imageFile.imageFileUrl(phone(), statSync(phone()).mtimeMs), width: 390, height: 844 },
    });
  });

  it("reads a relative path from where the agent was working", () => {
    const found = findPictures("See shots/phone.png and `./shots/phone.png`.", dir);
    expect(Object.keys(found ?? {}).sort()).toEqual(["./shots/phone.png", "shots/phone.png"]);
    expect(findPictures("See phone.png", path.join(dir, "shots"))).toHaveProperty(["phone.png"]);
    expect(findPictures("See phone.png", dir)).toBeUndefined();
    expect(findPictures("See shots/phone.png")).toBeUndefined();
  });

  it("finds a file name in the folder the message names", () => {
    writeFileSync(path.join(dir, "shots", "desk top.png"), png(1280, 800));
    const shots = path.join(dir, "shots");
    const named = (markdown: string, cwd?: string) => Object.keys(findPictures(markdown, cwd) ?? {}).sort();
    expect(named(`Both are in \`${shots}/\`:\n\n- phone.png\n- \`desk top.png\``)).toEqual(["desk top.png", "phone.png"]);
    expect(named(`In ${shots}, see phone.png.`, "/elsewhere")).toEqual(["phone.png"]);
    expect(named("In shots/: phone.png", dir)).toEqual(["phone.png"]);
    expect(named(`In ~/${path.relative(homedir(), shots)}: phone.png`)).toEqual(["phone.png"]);
    expect(named("In /no/such/folder/: phone.png")).toEqual([]);
  });

  it("takes the named folder's file over one of the same name where the agent was working", () => {
    writeFileSync(path.join(dir, "phone.png"), png(1, 1));
    expect(findPictures(`In ${dir}/shots: phone.png`, dir)?.["phone.png"]).toMatchObject({ width: 390 });
    expect(findPictures("See phone.png", dir)?.["phone.png"]).toMatchObject({ width: 1 });
  });

  it("reads a file address, an escaped path and one from the home folder", () => {
    const spaced = path.join(dir, "my shot.png");
    writeFileSync(spaced, png(10, 10));
    const escaped = spaced.replaceAll(" ", "%20");
    const home = `~/${path.relative(homedir(), phone())}`;
    const found = findPictures(`![](${pathToFileURL(spaced)}) ![](${escaped}) \`${home}\``);
    expect(Object.keys(found ?? {}).sort()).toEqual([escaped, String(pathToFileURL(spaced)), home].sort());
    expect(findPictures("![](file://elsewhere/a.png)")).toBeUndefined();
  });

  it("leaves out what is not there, not a file, not a picture or too large to serve", () => {
    mkdirSync(path.join(dir, "folder.png"));
    writeFileSync(path.join(dir, "page.png"), "<html>404</html>");
    writeFileSync(path.join(dir, "huge.png"), Buffer.concat([png(9000, 9000), Buffer.alloc(imageFile.IMAGE_FILE_MAX_BYTES)]));
    expect(findPictures("`gone.png` `folder.png` `page.png` `huge.png` `shots/phone.png/x.png`", dir)).toBeUndefined();
  });

  it("leaves a picture on the web to the web", () => {
    expect(findPictures("![](https://example.com/shots/phone.png) data:image/png", dir)).toBeUndefined();
  });

  it("reads a file again only once it has changed", () => {
    const read = vi.spyOn(imageFile, "readImageSize");
    const first = findPictures(phone())?.[phone()];
    expect(findPictures(phone())?.[phone()]).toEqual(first);
    expect(read).toHaveBeenCalledTimes(1);

    writeFileSync(phone(), png(400, 800));
    utimesSync(phone(), new Date(), new Date(Date.now() + 5000));
    const second = findPictures(phone())?.[phone()];
    expect(second).toMatchObject({ width: 400, height: 800 });
    expect(second?.url).not.toBe(first?.url);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("stops at the most one message shows", () => {
    const names = Array.from({ length: MAX_PICTURES + 5 }, (_, i) => `p${i}.png`);
    for (const name of names) writeFileSync(path.join(dir, name), png(1, 1));
    expect(Object.keys(findPictures(names.join(" "), dir) ?? {})).toHaveLength(MAX_PICTURES);
  });

  it("adds them to a message, and leaves one that names none as it is", () => {
    const message: ChatMessage = { id: "m", role: "assistant", content: "shots/phone.png", toolUses: [], blocks: [], timestamp: 0 };
    expect(withPictures(message, dir).pictures).toHaveProperty(["shots/phone.png"]);
    const plain = { ...message, content: "Done." };
    expect(withPictures(plain, dir)).toBe(plain);
  });
});
