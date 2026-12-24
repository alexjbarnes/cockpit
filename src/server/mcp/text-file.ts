// Text the caller already has in a file. A tool's argument is text the model
// has to write out word for word, so a long body costs its whole length in
// output and can come out altered. The issue tools take a file's path as well.
//
// Cockpit reads the file itself, outside the caller's own permission prompts
// and sandbox, so it only reads from the folders the caller works in.

import { readFileSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { getCockpitDir, getJobScratchpadDir } from "@/server/paths";
import { lookupCaller, lookupWorkingDir } from "./run-context";

/** The most text a file may hold, the same as an issue's plan. */
export const TEXT_FILE_MAX_CHARS = 200_000;
const MAX_CHARS_TEXT = TEXT_FILE_MAX_CHARS.toLocaleString("en-GB");

export interface TextArgument {
  /** The argument as given, or the file's text. */
  text: unknown;
  /** Set when the text came from a file, for the reply to name in its place. */
  file?: { path: string; characters: number };
}

/** The schema for the file alternative to a text argument. */
export function textFileParam(name: string): { type: "string"; description: string } {
  return {
    type: "string",
    description: `Absolute path of a text file to use in place of \`${name}\`. Use it whenever the text is already in a file, or a script can write it to one: it is stored exactly as the file has it, and is in neither the call nor the reply. The file must be in your working directory or a temporary directory, and at most ${MAX_CHARS_TEXT} characters.`,
  };
}

/**
 * A tool's text argument, given as `name` or as the path of a file in
 * `<name>File`. Throws, with a message for the model, for a file that cannot be
 * used or when both are given.
 */
export function textArgument(args: Record<string, unknown>, name: string, token: string): TextArgument {
  const param = `${name}File`;
  const given = args[param];
  // Some models fill in every parameter, with "" for the ones they mean to
  // leave out, so an empty value on either side counts as not given.
  if (given === undefined || given === null || given === "") return { text: args[name] };
  if (args[name]) throw new Error(`Give ${name} or ${param}, not both`);
  if (typeof given !== "string" || !path.isAbsolute(given)) throw new Error(`${param} must be the absolute path of a text file`);

  const file = realPath(given);
  if (!file) throw new Error(`File does not exist: ${given}`);
  const roots = readableRoots(token);
  if (!mayRead(file, roots)) {
    throw new Error(`${param} must be inside one of: ${roots.join(", ")}. Copy the file there first: ${given}`);
  }
  const stat = statSync(file);
  if (!stat.isFile()) throw new Error(`Not a file: ${given}`);
  // No character takes more than four bytes, so a file past this is too long
  // whatever is in it, and is refused without being read.
  if (stat.size > TEXT_FILE_MAX_CHARS * 4) throw new Error(tooLong(given));

  const text = decode(readFileSync(file));
  if (text === undefined) throw new Error(`Not a UTF-8 text file: ${given}`);
  if (text.length > TEXT_FILE_MAX_CHARS) throw new Error(tooLong(given));
  if (!text.trim()) throw new Error(`The file is empty: ${given}`);
  return { text, file: { path: given, characters: text.length } };
}

function tooLong(file: string): string {
  return `The file is longer than ${MAX_CHARS_TEXT} characters: ${file}. Attach it with add_issue_attachment and write a summary instead.`;
}

function decode(bytes: Buffer): string | undefined {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return text.includes("\0") ? undefined : text;
  } catch {
    return undefined;
  }
}

function realPath(file: string): string | undefined {
  try {
    return realpathSync(file);
  } catch {
    return undefined;
  }
}

/** The folders a caller's files may be in: where it works, a job's own storage,
 *  and the temporary directories. */
function readableRoots(token: string): string[] {
  const caller = lookupCaller(token);
  const dirs = [lookupWorkingDir(token), caller?.kind === "job" ? getJobScratchpadDir(caller.run.jobId) : undefined, tmpdir(), "/tmp"];
  const real = dirs.map((dir) => dir && realPath(dir)).filter((dir): dir is string => !!dir);
  return [...new Set(real)];
}

function contains(dir: string, target: string): boolean {
  const rel = path.relative(dir, target);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** Cockpit's own folder holds its password and the providers' keys, so a root
 *  that merely has it inside does not open it. A root within it, such as an
 *  issue's worktree or a job's storage, is the caller's own. */
function mayRead(file: string, roots: string[]): boolean {
  const cockpit = realPath(getCockpitDir());
  return roots.some((root) => {
    if (!contains(root, file)) return false;
    if (!cockpit || !contains(cockpit, file)) return true;
    return root !== cockpit && contains(cockpit, root);
  });
}
