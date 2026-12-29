import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NewIssueDraft } from "@/lib/new-issue-draft";

const BLANK: NewIssueDraft = { projectId: null, workflowId: null, status: null, priority: "", title: "", description: "", images: [] };

describe("the new issue being written", () => {
  const store = new Map<string, string>();
  let lib: typeof import("@/lib/new-issue-draft");

  /** The module as a page that has just loaded has it. */
  async function reload(): Promise<void> {
    vi.resetModules();
    lib = await import("@/lib/new-issue-draft");
  }

  beforeEach(async () => {
    store.clear();
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    });
    await reload();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const written: NewIssueDraft = {
    projectId: "p1",
    workflowId: "",
    status: "Refining",
    priority: "2",
    title: "Sort suppliers by distance",
    description: "Nearest first.",
    images: [new File(["x"], "map.png", { type: "image/png" })],
  };

  it("is blank until something is written", () => {
    expect(lib.readNewIssueDraft()).toEqual(BLANK);
  });

  it("comes back as it was left, pictures included", () => {
    lib.keepNewIssueDraft(written);
    const back = lib.readNewIssueDraft();
    expect(back).toEqual(written);
    expect(back.images[0], "the file itself, to be sent").toBe(written.images[0]);
  });

  it("keeps the text through a reload, which loses the pictures", async () => {
    lib.keepNewIssueDraft(written);
    await reload();
    expect(lib.readNewIssueDraft()).toEqual({ ...written, images: [] });
  });

  it("is forgotten once it is created or cancelled", async () => {
    lib.keepNewIssueDraft(written);
    lib.forgetNewIssueDraft();
    expect(lib.readNewIssueDraft()).toEqual(BLANK);
    await reload();
    expect(lib.readNewIssueDraft()).toEqual(BLANK);
  });

  it("does not keep choices alone: with nothing written the next form follows its page", () => {
    lib.keepNewIssueDraft({ ...written, title: "  ", description: "\n", images: [] });
    expect(store.size).toBe(0);
    expect(lib.readNewIssueDraft()).toEqual(BLANK);
  });

  it("drops what was kept when the text is taken out again", () => {
    lib.keepNewIssueDraft(written);
    lib.keepNewIssueDraft({ ...written, title: "", description: "", images: [] });
    expect(lib.readNewIssueDraft()).toEqual(BLANK);
  });

  it.each([
    ["a title", { title: "Sort suppliers" }],
    ["a description", { description: "Nearest first." }],
    ["a picture", { images: written.images }],
  ])("keeps one with only %s", (_what, part) => {
    lib.keepNewIssueDraft({ ...BLANK, ...part });
    expect(lib.readNewIssueDraft()).toEqual({ ...BLANK, ...part });
  });

  it("does not show pictures whose text went from the storage it shares with a frame", () => {
    lib.keepNewIssueDraft(written);
    store.clear();
    expect(lib.readNewIssueDraft()).toEqual(BLANK);
  });

  it("starts blank on anything stored that is not a draft", () => {
    for (const value of ["{", "5", "[]", '"text"', '{"title":5,"priority":null,"images":["x"]}']) {
      store.set("cockpit_new_issue_draft", value);
      expect(lib.readNewIssueDraft(), value).toEqual(BLANK);
    }
  });

  it("still lets an issue be written with storage off", () => {
    const off = () => {
      throw new Error("storage is off");
    };
    vi.stubGlobal("sessionStorage", { getItem: off, setItem: off, removeItem: off });
    expect(() => lib.keepNewIssueDraft(written)).not.toThrow();
    expect(lib.readNewIssueDraft()).toEqual(BLANK);
    expect(() => lib.forgetNewIssueDraft()).not.toThrow();
  });
});
