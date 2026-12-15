import { describe, expect, it } from "vitest";
import { FRAME_PART_CHARS, FrameAssembler, splitFrame } from "@/lib/ws-frames";

describe("splitFrame", () => {
  it("sends a small message as it is", () => {
    const payload = JSON.stringify({ type: "pong" });
    expect(splitFrame(payload, 1)).toEqual([payload]);
    const exact = "x".repeat(FRAME_PART_CHARS);
    expect(splitFrame(exact, 1)).toEqual([exact]);
  });

  it("parts a large message, each part small enough to arrive on its own", () => {
    const payload = JSON.stringify({ type: "history", text: "a".repeat(FRAME_PART_CHARS * 3) });
    const parts = splitFrame(payload, 7);
    expect(parts.length).toBe(4);
    parts.forEach((part, index) => {
      expect(part.startsWith(`\u0002${7}:${index}:4\n`)).toBe(true);
      expect(part.length).toBeLessThanOrEqual(FRAME_PART_CHARS + 20);
    });
  });

  it("never cuts a surrogate pair in two", () => {
    // An emoji is two UTF-16 units; at an odd size one would straddle each cut.
    const payload = "😀".repeat(50);
    const parts = splitFrame(payload, 1, 7);
    for (const part of parts) {
      const slice = part.slice(part.indexOf("\n") + 1);
      expect(slice).not.toMatch(/[\ud800-\udbff]$/);
      expect(slice).not.toMatch(/^[\udc00-\udfff]/);
    }
    const assembler = new FrameAssembler();
    let whole: string | null = null;
    for (const part of parts) whole = assembler.accept(part);
    expect(whole).toBe(payload);
  });

  it("does not loop on a part size too small to hold a pair", () => {
    const payload = "😀😀";
    const parts = splitFrame(payload, 1, 1);
    const assembler = new FrameAssembler();
    let whole: string | null = null;
    for (const part of parts) whole = assembler.accept(part);
    expect(whole).toBe(payload);
  });
});

describe("FrameAssembler", () => {
  it("passes a whole message straight through", () => {
    expect(new FrameAssembler().accept('{"type":"pong"}')).toBe('{"type":"pong"}');
  });

  it("holds the parts until the last arrives, then gives back the message", () => {
    const payload = JSON.stringify({ type: "history", messages: ["x".repeat(FRAME_PART_CHARS * 2)] });
    const parts = splitFrame(payload, 3);
    const assembler = new FrameAssembler();
    const results = parts.map((part) => assembler.accept(part));
    expect(results.slice(0, -1).every((r) => r === null)).toBe(true);
    expect(JSON.parse(results.at(-1) as string)).toEqual(JSON.parse(payload));
  });

  it("keeps two parted messages apart by id", () => {
    const a = JSON.stringify({ a: "a".repeat(40) });
    const b = JSON.stringify({ b: "b".repeat(40) });
    const partsA = splitFrame(a, 1, 16);
    const partsB = splitFrame(b, 2, 16);
    const assembler = new FrameAssembler();
    const out: string[] = [];
    for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
      for (const part of [partsA[i], partsB[i]]) {
        if (!part) continue;
        const whole = assembler.accept(part);
        if (whole !== null) out.push(whole);
      }
    }
    expect(out).toEqual([a, b]);
  });

  it("puts parts back in order whichever order they come in", () => {
    const payload = "0123456789".repeat(10);
    const parts = splitFrame(payload, 9, 16);
    const assembler = new FrameAssembler();
    const reversed = [...parts].reverse();
    const results = reversed.map((part) => assembler.accept(part));
    expect(results.at(-1)).toBe(payload);
  });

  it("counts a repeated part once", () => {
    const parts = splitFrame("abcdefghij".repeat(4), 4, 16);
    const assembler = new FrameAssembler();
    expect(assembler.accept(parts[0])).toBeNull();
    expect(assembler.accept(parts[0])).toBeNull();
    expect(assembler.accept(parts[1])).toBeNull();
    expect(assembler.accept(parts[2])).toBe("abcdefghij".repeat(4));
  });

  it("ignores a part it cannot read", () => {
    const assembler = new FrameAssembler();
    expect(assembler.accept("\u0002no newline")).toBeNull();
    expect(assembler.accept("\u0002x:y:z\nslice")).toBeNull();
    expect(assembler.accept("\u00021:5:2\nslice")).toBeNull();
    expect(assembler.accept("\u00021:-1:2\nslice")).toBeNull();
  });
});
