import { describe, expect, it } from "vitest";
import { toggleTaskItem } from "@/lib/markdown-tasks";

const doc = "- [ ] first\n- [x] second\n- [ ] third";

describe("toggleTaskItem", () => {
  it("checks the nth item and leaves the others", () => {
    expect(toggleTaskItem(doc, 0, true)).toBe("- [x] first\n- [x] second\n- [ ] third");
    expect(toggleTaskItem(doc, 2, true)).toBe("- [ ] first\n- [x] second\n- [x] third");
  });

  it("unchecks", () => {
    expect(toggleTaskItem(doc, 1, false)).toBe("- [ ] first\n- [ ] second\n- [ ] third");
  });

  it("counts nested and ordered items in source order", () => {
    const nested = "- [ ] parent\n  - [ ] child\n\n1. [ ] ordered";
    expect(toggleTaskItem(nested, 1, true)).toBe("- [ ] parent\n  - [x] child\n\n1. [ ] ordered");
    expect(toggleTaskItem(nested, 2, true)).toBe("- [ ] parent\n  - [ ] child\n\n1. [x] ordered");
  });

  it("counts blockquote task items", () => {
    const quoted = "> - [ ] quoted\n- [ ] plain";
    expect(toggleTaskItem(quoted, 0, true)).toBe("> - [x] quoted\n- [ ] plain");
    expect(toggleTaskItem(quoted, 1, true)).toBe("> - [ ] quoted\n- [x] plain");
  });

  it("matches remark-gfm: a bare marker is not a task item", () => {
    const bare = "- [ ]\n- [ ] real";
    expect(toggleTaskItem(bare, 0, true)).toBe("- [ ]\n- [x] real");
  });

  it("accepts uppercase X without rewriting an unchanged state", () => {
    const upper = "- [X] done";
    expect(toggleTaskItem(upper, 0, true)).toBe(upper);
    expect(toggleTaskItem(upper, 0, false)).toBe("- [ ] done");
  });

  it("returns the input for an out-of-range index", () => {
    expect(toggleTaskItem(doc, 3, true)).toBe(doc);
    expect(toggleTaskItem(doc, -1, true)).toBe(doc);
  });
});
