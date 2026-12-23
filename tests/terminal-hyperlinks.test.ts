import { describe, expect, it } from "vitest";
import { createHyperlinkStripper } from "@/lib/terminal-hyperlinks";

const strip = (text: string) => createHyperlinkStripper().push(text);

/** Every way of cutting `text` into two chunks, and into three. */
function splits(text: string): string[][] {
  const out: string[][] = [];
  for (let i = 0; i <= text.length; i++) {
    out.push([text.slice(0, i), text.slice(i)]);
    for (let j = i; j <= text.length; j++) out.push([text.slice(0, i), text.slice(i, j), text.slice(j)]);
  }
  return out;
}

describe("createHyperlinkStripper", () => {
  it("removes a link ended by BEL and keeps its text", () => {
    expect(strip("a\x1b]8;;https://example.com/x\x07link\x1b]8;;\x07b")).toBe("alinkb");
  });

  it("removes a link ended by ST, with parameters", () => {
    expect(strip("\x1b]8;id=7;file:///repo/src/a.ts\x1b\\src/a.ts\x1b]8;;\x1b\\ done")).toBe("src/a.ts done");
  });

  it("passes everything else through unchanged", () => {
    const text = "\x1b]0;✳ Claude Code\x07\x1b[31mred\x1b[0m plain\r\n\x1b]7501;state\x1b\\";
    expect(strip(text)).toBe(text);
    expect(strip("no escapes at all")).toBe("no escapes at all");
  });

  it("ends a link cut short by a new escape sequence and keeps that sequence", () => {
    expect(strip("\x1b]8;;https://a.test\x1b[31mred")).toBe("\x1b[31mred");
  });

  it("ends a link cut short by CAN or SUB and keeps the byte", () => {
    expect(strip("\x1b]8;;https://a.test\x18text")).toBe("\x18text");
    expect(strip("\x1b]8;;https://a.test\x1atext")).toBe("\x1atext");
  });

  it("gives the same result however the stream is cut into frames", () => {
    const stream =
      "⏺ Read(\x1b]8;;file:///r/a.ts\x1b\\a.ts\x1b]8;;\x1b\\)\r\n\x1b[2m  ⎿  \x1b]8;id=2;https://t.test/m?x=1\x07msg\x1b]8;;\x07\x1b[22m\x1b]0;t\x07\x1b]8;;https://cut.test\x1b[1mB\x1b[0m";
    const expected = "⏺ Read(a.ts)\r\n\x1b[2m  ⎿  msg\x1b[22m\x1b]0;t\x07\x1b[1mB\x1b[0m";
    expect(strip(stream)).toBe(expected);
    for (const chunks of splits(stream)) {
      const stripper = createHyperlinkStripper();
      const got = chunks.map((chunk) => stripper.push(chunk)).join("");
      expect(got, JSON.stringify(chunks)).toBe(expected);
    }
  });

  it("holds a chunk's trailing ESC until the next chunk says what it starts", () => {
    const stripper = createHyperlinkStripper();
    expect(stripper.push("abc\x1b")).toBe("abc");
    expect(stripper.push("[0m")).toBe("\x1b[0m");
    expect(stripper.push("x\x1b]")).toBe("x");
    expect(stripper.push("0;title\x07")).toBe("\x1b]0;title\x07");
  });

  it("keeps a new sequence that starts right after a link's last chunk ends on ESC", () => {
    const stripper = createHyperlinkStripper();
    expect(stripper.push("\x1b]8;;https://a.test\x1b")).toBe("");
    expect(stripper.push("[1mB")).toBe("\x1b[1mB");
  });

  it("drops a link that spans several chunks", () => {
    const stripper = createHyperlinkStripper();
    expect(stripper.push("before \x1b]8;;https://a.")).toBe("before ");
    expect(stripper.push("test/long/path")).toBe("");
    expect(stripper.push("\x07text")).toBe("text");
  });

  it("forgets an open link on reset", () => {
    const stripper = createHyperlinkStripper();
    expect(stripper.push("\x1b]8;;https://a.test")).toBe("");
    stripper.reset();
    expect(stripper.push("text")).toBe("text");
    expect(stripper.push("\x1b]8")).toBe("");
    stripper.reset();
    expect(stripper.push(";;not a link now")).toBe(";;not a link now");
  });
});
