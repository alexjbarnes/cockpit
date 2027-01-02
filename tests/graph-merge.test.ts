// A graph file both sides of a merge changed: everything either side added is
// in the result, nothing either side took out is, and graphene can still read
// it. Its own reader is strict, so `read` here refuses what it would.

import { describe, expect, it } from "vitest";
import { mergeGraphFile } from "@/server/graph-merge";

const NODE = ".graphene/nodes/auth.md";

interface Parts {
  summary?: string;
  covers?: string[];
  commit?: string;
  edges?: string[];
  notes?: string[];
}

/** A node as graphene writes one. */
function node({ summary = "Sessions", covers = ["src/auth/"], commit = "aaaaaaa", edges = [], notes = [] }: Parts = {}): string {
  const list = (key: string, items: string[]) => (items.length > 0 ? [`${key}:`, ...items.map((item) => `  - ${item}`)] : []);
  const header = ["type: subsystem", `summary: ${summary}`, ...list("covers", covers)];
  if (commit) header.push(`last_commit: ${commit}`);
  header.push(...list("edges", edges));
  return `---\n${header.join("\n")}\n---\n${notes.length > 0 ? `\n${notes.join("\n")}\n` : ""}`;
}

/** Read as graphene does: an unknown or stray line in the header is an error,
 *  and every note ends with its id. */
function read(text: string): Required<Parts> {
  const [, header, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text) ?? [];
  const out: Required<Parts> = { summary: "", covers: [], commit: "", edges: [], notes: [] };
  let list: string[] | undefined;
  for (const line of header.split("\n")) {
    if (line.startsWith("  - ") && list) {
      list.push(line.slice(4));
      continue;
    }
    const [, key, value] = /^(type|summary|covers|last_commit|edges):(.*)$/.exec(line) ?? [];
    if (!key) throw new Error(`Malformed header line: ${line}`);
    list = undefined;
    if (key === "covers" || key === "edges") {
      list = [];
      out[key] = list;
    } else if (key !== "type") {
      out[key === "summary" ? "summary" : "commit"] = value.trim();
    }
  }
  out.notes = body.split(/\n(?! )/).filter((note) => note.trim());
  for (const note of out.notes) if (!/^- [\s\S]* <!-- id:\S+ -->$/.test(note)) throw new Error(`Malformed note: ${note}`);
  return out;
}

const A = "- Sessions expire after 30 minutes <!-- id:aaaa -->";
const B = "- Cookies are signed <!-- id:bbbb -->";
const OURS = "- Logout is a POST <!-- id:cccc -->";
const THEIRS = "- Tokens rotate:\n  on every refresh,\n  \n  and on logout <!-- id:dddd -->";

async function merge(base: Parts | null, ours: Parts, theirs: Parts): Promise<Required<Parts>> {
  return read(await mergeGraphFile(NODE, { base: base ? node(base) : "", ours: node(ours), theirs: node(theirs) }));
}

describe("a graph node both sides changed", () => {
  it("keeps the notes each side added, after the ones both had", async () => {
    const merged = await merge({ notes: [A, B] }, { notes: [A, B, OURS], commit: "bbbbbbb" }, { notes: [A, B, THEIRS], commit: "ccccccc" });
    expect(merged.notes).toEqual([A, B, OURS, THEIRS]);
    // One of them, and not a line for each: this branch's own.
    expect(merged.commit).toBe("bbbbbbb");
  });

  it("stays readable when one side's list item meets the other's commit line", async () => {
    // By lines the two are one conflict, and keeping both sides of it puts the
    // item after a `last_commit`, where graphene cannot read it.
    const merged = await merge(
      { covers: ["src/auth/"] },
      { covers: ["src/auth/"], commit: "bbbbbbb" },
      { covers: ["src/auth/", "src/session.ts"], commit: "ccccccc" },
    );
    expect(merged.covers).toEqual(["src/auth/", "src/session.ts"]);
    expect(merged.commit).toBe("bbbbbbb");
  });

  it("keeps what each side added to the same list, one that was not there before included", async () => {
    const merged = await merge(
      { covers: ["src/auth/"] },
      { covers: ["src/auth/", "src/a.ts"], edges: ["to: db type: depends_on"], commit: "bbbbbbb" },
      { covers: ["src/auth/", "src/b.ts"], edges: ["to: api type: related_to"], commit: "ccccccc" },
    );
    expect(merged.covers).toEqual(["src/auth/", "src/a.ts", "src/b.ts"]);
    expect(merged.edges).toEqual(["to: db type: depends_on", "to: api type: related_to"]);
  });

  it("does not bring back what either side took out", async () => {
    const merged = await merge(
      { notes: [A, B], covers: ["src/auth/", "src/old.ts"] },
      { notes: [B, OURS], covers: ["src/auth/", "src/old.ts", "src/a.ts"] },
      { notes: [A, THEIRS], covers: ["src/auth/"], commit: "ccccccc" },
    );
    expect(merged.notes).toEqual([OURS, THEIRS]);
    expect(merged.covers).toEqual(["src/auth/", "src/a.ts"]);
    expect((await merge({ covers: ["a", "b"] }, { covers: [] }, { covers: ["b", "c"] })).covers).toEqual(["c"]);
  });

  it("takes a change only one side made, and this branch's where both did", async () => {
    const theirs = await merge({ summary: "Old" }, { summary: "Old", notes: [OURS] }, { summary: "New", notes: [THEIRS] });
    expect(theirs.summary).toBe("New");
    expect((await merge({ summary: "Old" }, { summary: "Ours" }, { summary: "Theirs" })).summary).toBe("Ours");
    // Cleared here and moved on there.
    expect((await merge({}, { commit: "" }, { commit: "ccccccc" })).commit).toBe("ccccccc");
    expect((await merge({}, { commit: "" }, { notes: [A] })).commit).toBe("");
  });

  it("merges a node each side made for itself", async () => {
    const merged = await merge(null, { covers: ["a"], notes: [A, OURS] }, { covers: ["b"], notes: [A, THEIRS] });
    expect(merged.covers).toEqual(["a", "b"]);
    expect(merged.notes).toEqual([A, OURS, THEIRS]);
  });

  it("writes a node out as graphene does", async () => {
    const side = { covers: ["src/auth/", "src/a.ts"], notes: [A, OURS] };
    expect(await mergeGraphFile(NODE, { base: node(), ours: node(side), theirs: node({ summary: "New" }) })).toBe(
      node({ ...side, summary: "New" }),
    );
    const bare = { ours: node({ commit: "bbbbbbb" }), theirs: node({ summary: "New" }) };
    expect(await mergeGraphFile(NODE, { base: node(), ...bare })).toBe(node({ summary: "New", commit: "bbbbbbb" }));
  });
});

describe("a graph file that is not a node", () => {
  const fact = (text: string) => `---\ncategory: convention\nsubject: builds\n---\n\n${text}\n`;

  it("keeps both sides' lines where they disagree, and either side's elsewhere", async () => {
    const lines = ["Run make.", "", "On a Mac too.", "", "Never by hand.", "", "It takes a minute.", "", "Or two."];
    const edited = (at: number, text: string) => fact(lines.map((line, i) => (i === at ? text : line)).join("\n"));
    const merged = await mergeGraphFile(".graphene/facts/convention__builds.md", {
      base: fact(lines.join("\n")),
      ours: edited(0, "Run make build."),
      theirs: edited(0, "Run make all.").replace("Or two.", "Or three."),
    });
    expect(merged).toBe(fact(["Run make build.", "Run make all.", ...lines.slice(1, -1), "Or three."].join("\n")));
  });

  it("keeps the spacing of one that is written as a list", async () => {
    const shared = "- Run make.\n\n- On a Mac too.\n\n";
    const merged = await mergeGraphFile(".graphene/facts/convention__builds.md", {
      base: fact(shared.trim()),
      ours: fact(`${shared}- Not by hand.`),
      theirs: fact(`${shared}- It is slow.`),
    });
    expect(merged).toBe(fact(`${shared}- Not by hand.\n- It is slow.`));
  });

  it("is how a node that does not read as one is merged too", async () => {
    expect(await mergeGraphFile(NODE, { base: "", ours: "ours\n", theirs: "theirs\n" })).toBe("ours\ntheirs\n");
    const prose = (text: string) => `---\ntype: module\n---\n\n${text}\n\nThe end.\n`;
    expect(await mergeGraphFile(NODE, { base: prose("One."), ours: prose("Two."), theirs: prose("Three.") })).toBe(prose("Two.\nThree."));
  });
});
