import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearToken, registerAuthToken, registerRunContext, registerSessionContext, registerWorkingDir } from "@/server/mcp/run-context";
import { TEXT_FILE_MAX_CHARS, textArgument, textFileParam } from "@/server/mcp/text-file";
import { getCockpitDir, getJobScratchpadDir } from "@/server/paths";

const SESSION = "text-file-session";
const JOB = "text-file-job";
const ASSISTANT = "text-file-assistant";

/** A real file that is in no temporary directory. */
const OUTSIDE = path.resolve("package.json");

let work: string;

function put(file: string, content: string | Buffer): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

/** What descriptionFile gives a caller, or the message it is refused with. */
function read(file: unknown, token = SESSION): string {
  try {
    return String(textArgument({ descriptionFile: file }, "description", token).text);
  } catch (err) {
    return `refused: ${(err as Error).message}`;
  }
}

beforeAll(() => {
  work = mkdtempSync(path.join(tmpdir(), "cockpit-text-file-"));
  registerSessionContext(SESSION, "s1", "Session");
  registerWorkingDir(SESSION, work);
  registerRunContext(JOB, { jobId: "job-1", jobName: "Nightly", runId: "run-1" });
  registerWorkingDir(JOB, work);
  registerAuthToken(ASSISTANT);
  registerWorkingDir(ASSISTANT, getCockpitDir());
});

afterAll(() => {
  for (const token of [SESSION, JOB, ASSISTANT]) clearToken(token);
  rmSync(work, { recursive: true, force: true });
});

describe("textArgument", () => {
  it("passes an inline argument through untouched", () => {
    expect(textArgument({ description: "Inline" }, "description", SESSION)).toEqual({ text: "Inline" });
    expect(textArgument({ description: "" }, "description", SESSION)).toEqual({ text: "" });
    expect(textArgument({ description: 42 }, "description", SESSION)).toEqual({ text: 42 });
    expect(textArgument({}, "description", SESSION)).toEqual({ text: undefined });
  });

  it("reads the file exactly, and names it with its length", () => {
    const text = "# Finding\r\n\n  indented, “quoted” & <escaped>\n\n```sh\ncurl -s x\n```\n";
    const file = put(path.join(work, "finding.md"), text);
    expect(textArgument({ descriptionFile: file }, "description", SESSION)).toEqual({
      text,
      file: { path: file, characters: text.length },
    });
  });

  it("refuses both, but takes an empty value as not given", () => {
    const file = put(path.join(work, "both.md"), "From the file");
    expect(() => textArgument({ body: "Inline", bodyFile: file }, "body", SESSION)).toThrow("Give body or bodyFile, not both");
    expect(textArgument({ body: "", bodyFile: file }, "body", SESSION).text).toBe("From the file");
    expect(textArgument({ body: "Inline", bodyFile: "" }, "body", SESSION)).toEqual({ text: "Inline" });
    expect(textArgument({ body: "Inline", bodyFile: null }, "body", SESSION)).toEqual({ text: "Inline" });
  });

  it("refuses a path it cannot use, saying why", () => {
    expect(read("notes.md")).toContain("must be the absolute path");
    expect(read(["/tmp/a.md"])).toContain("must be the absolute path");
    expect(read(path.join(work, "missing.md"))).toContain("does not exist");
    expect(read(work)).toContain("Not a file");
  });

  it("refuses a file that is not text, is empty, or is too long", () => {
    expect(read(put(path.join(work, "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9])))).toContain("Not a UTF-8 text file");
    expect(read(put(path.join(work, "binary.txt"), Buffer.from([0x61, 0x00, 0x62])))).toContain("Not a UTF-8 text file");
    expect(read(put(path.join(work, "empty.md"), " \n"))).toContain("The file is empty");
    expect(read(put(path.join(work, "most.md"), "a".repeat(TEXT_FILE_MAX_CHARS)))).toHaveLength(TEXT_FILE_MAX_CHARS);
    expect(read(put(path.join(work, "over.md"), "a".repeat(TEXT_FILE_MAX_CHARS + 1)))).toContain("longer than 200,000 characters");
    expect(read(put(path.join(work, "huge.md"), "a".repeat(TEXT_FILE_MAX_CHARS * 4 + 1)))).toContain("longer than 200,000 characters");
  });
});

// The tool call runs in Cockpit, so without a fence it would read any file for
// a caller whose own reads are asked about or sandboxed.
describe("which files a caller may name", () => {
  it("one in its working directory or a temporary directory", () => {
    const elsewhere = mkdtempSync(path.join(tmpdir(), "cockpit-text-file-other-"));
    expect(read(put(path.join(elsewhere, "a.md"), "Temporary"))).toBe("Temporary");
    rmSync(elsewhere, { recursive: true, force: true });

    expect(read(OUTSIDE)).toContain("descriptionFile must be inside one of:");
    registerWorkingDir(SESSION, path.dirname(OUTSIDE));
    expect(read(OUTSIDE)).toContain('"name"');
    registerWorkingDir(SESSION, work);
  });

  it("not one reached through a link that leads out", () => {
    const link = path.join(work, "link.md");
    symlinkSync(OUTSIDE, link);
    expect(read(link)).toContain("must be inside one of:");
  });

  it("not one above its working directory, however the path is written", () => {
    const src = path.join(path.dirname(OUTSIDE), "src");
    registerWorkingDir(SESSION, src);
    expect(read(`${src}/../package.json`)).toContain("must be inside one of:");
    registerWorkingDir(SESSION, work);
  });

  it("nothing in Cockpit's own folder, even from a directory above it", () => {
    const secret = put(path.join(getCockpitDir(), "providers.json"), '{"key":"not-a-real-key"}');
    expect(read(secret)).toContain("must be inside one of:");
    registerWorkingDir(SESSION, path.dirname(getCockpitDir()));
    expect(read(secret)).toContain("must be inside one of:");
    registerWorkingDir(SESSION, work);
    // The assistant's working directory is Cockpit's folder itself.
    expect(read(secret, ASSISTANT)).toContain("must be inside one of:");
  });

  it("one in a worktree kept inside Cockpit's folder, for the session working there", () => {
    const worktree = path.join(getCockpitDir(), "worktrees", "CK-1");
    const file = put(path.join(worktree, "plan.md"), "The plan");
    expect(read(file)).toContain("must be inside one of:");
    registerWorkingDir(SESSION, worktree);
    expect(read(file)).toBe("The plan");
    registerWorkingDir(SESSION, work);
  });

  it("one in a job's own storage, for that job only", () => {
    const own = put(path.join(getJobScratchpadDir("job-1"), "report.md"), "The report");
    const other = put(path.join(getJobScratchpadDir("job-2"), "report.md"), "Another job's");
    expect(read(own, JOB)).toBe("The report");
    expect(read(other, JOB)).toContain("must be inside one of:");
    expect(read(own, SESSION)).toContain("must be inside one of:");
  });
});

describe("textFileParam", () => {
  it("names the argument it stands in for and the limit", () => {
    const param = textFileParam("content");
    expect(param.type).toBe("string");
    expect(param.description).toContain("`content`");
    expect(param.description).toContain("200,000");
  });
});
