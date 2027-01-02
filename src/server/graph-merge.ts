// A graphene file that two branches both changed, put back together with what
// each of them wrote.
//
// Every branch that learns something adds to the same few node files, so git
// finds conflicts in them where nobody disagrees: both sides moved a node's
// `last_commit` on, or added a note at its end. Keeping both sides' lines is
// not enough for a node. One side's new list item can land after the other
// side's `last_commit`, and graphene cannot read the file after that. So a node
// is merged as what it is, a header of entries and a list of notes, each of
// them a line with any indented lines under it.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitOutput } from "./git-worktree";

export interface Versions {
  /** What both sides started from. Empty when each made the file for itself. */
  base: string;
  ours: string;
  theirs: string;
}

interface Node {
  /** The header's entries by their key, each with its list. */
  header: Map<string, string>;
  notes: string[];
}

function entries(text: string): string[] {
  return text.split(/\n(?! )/).filter((entry) => entry.trim());
}

function readNode(text: string): Node | null {
  if (!text) return { header: new Map(), notes: [] };
  const [, header, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text) ?? [];
  if (header === undefined) return null;
  const notes = entries(body);
  if (!notes.every((note) => note.startsWith("- "))) return null;
  return { header: new Map(entries(header).map((entry) => [entry.split(":", 1)[0], entry])), notes };
}

/** What is on both sides or was added by either, without what either took out. */
function mergeItems(base: string[], ours: string[], theirs: string[]): string[] {
  const kept = ours.filter((item) => theirs.includes(item) || !base.includes(item));
  return [...kept, ...theirs.filter((item) => !ours.includes(item) && !base.includes(item))];
}

/** One entry of the header. Where both sides changed a value it is ours, and
 *  where both changed a list it has what each of them added. */
function mergeEntry(base: string | undefined, ours: string | undefined, theirs: string | undefined): string | undefined {
  if (theirs === base) return ours;
  if (ours === base) return theirs;
  const [was, mine, other] = [base, ours, theirs].map((entry) => entry?.split("\n").slice(1) ?? []);
  if (mine.length + other.length === 0) return ours ?? theirs;
  const [key] = (ours ?? theirs ?? "").split("\n");
  return [key, ...mergeItems(was, mine, other)].join("\n");
}

function mergeNode(versions: Versions): string | null {
  const [base, ours, theirs] = [versions.base, versions.ours, versions.theirs].map(readNode);
  if (!base || !ours || !theirs) return null;
  const header = [...new Set([...ours.header.keys(), ...theirs.header.keys()])]
    .map((key) => mergeEntry(base.header.get(key), ours.header.get(key), theirs.header.get(key)))
    .filter((entry) => entry !== undefined);
  const notes = mergeItems(base.notes, ours.notes, theirs.notes);
  return `---\n${header.join("\n")}\n---\n${notes.length > 0 ? `\n${notes.join("\n")}\n` : ""}`;
}

/** git's own merge of the lines, with both sides' where they conflict. */
async function mergeLines(versions: Versions): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "cockpit-merge-"));
  try {
    for (const [name, text] of Object.entries(versions)) writeFileSync(join(dir, name), text);
    return await gitOutput(dir, ["merge-file", "-p", "--union", "ours", "base", "theirs"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The file at `path` in a repository's graph, from both sides of a merge. */
export async function mergeGraphFile(path: string, versions: Versions): Promise<string> {
  return (path.startsWith(".graphene/nodes/") && mergeNode(versions)) || mergeLines(versions);
}
