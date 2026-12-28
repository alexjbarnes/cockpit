// A transcript's messages come with the pictures their text names (CK-140),
// each path read from where Claude was working when it wrote the message.
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadMoreMessages, loadTranscript, loadTranscriptFileAbs } from "@/server/transcript";

describe("a transcript's pictures", () => {
  const savedClaudeDir = process.env.CLAUDE_CONFIG_DIR;
  let root: string;
  let cwd: string;
  let file: string;
  const sessionId = randomUUID();

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "cockpit-transcript-pictures-"));
    process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude");
    cwd = path.join(root, "repo");
    mkdirSync(path.join(cwd, "web"), { recursive: true });
    const folder = path.join(root, "claude", "projects", cwd.replace(/[/.]/g, "-"));
    mkdirSync(folder, { recursive: true });
    file = path.join(folder, `${sessionId}.jsonl`);
    for (const name of ["root.svg", "web/chart.svg"]) writeFileSync(path.join(cwd, name), '<svg width="40" height="20"/>');
  });

  afterEach(() => {
    if (savedClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = savedClaudeDir;
    rmSync(root, { recursive: true, force: true });
  });

  const entry = (type: "user" | "assistant", text: string, over: { id?: string; cwd?: string } = {}) => ({
    parentUuid: randomUUID(),
    type,
    message: {
      id: over.id ?? `msg_${randomUUID()}`,
      role: type,
      content: type === "user" ? text : [{ type: "text", text }],
    },
    uuid: randomUUID(),
    timestamp: "2026-12-24T09:00:00.000Z",
    sessionId,
    cwd: over.cwd ?? cwd,
  });
  const write = (...entries: object[]) => writeFileSync(file, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
  const named = (messages: { pictures?: object }[]) => messages.map((m) => Object.keys(m.pictures ?? {}));

  it("come from what Claude wrote, not from what the user did", async () => {
    write(entry("user", "Look at root.svg"), entry("assistant", "Here is `root.svg`."), entry("assistant", "Done."));
    const { messages } = await loadTranscript(sessionId, cwd);
    expect(named(messages)).toEqual([[], ["root.svg"], []]);
    expect(messages[1].pictures?.["root.svg"]).toMatchObject({ width: 40, height: 20 });
    expect(messages[2]).not.toHaveProperty("pictures");
  });

  it("are found from the folder each message was written in", async () => {
    const web = path.join(cwd, "web");
    write(entry("assistant", "chart.svg", { cwd: web }), entry("assistant", "chart.svg"));
    expect(named((await loadTranscript(sessionId, cwd)).messages)).toEqual([["chart.svg"], []]);
  });

  it("gather on a message the CLI wrote over several lines", async () => {
    write(entry("assistant", "root.svg", { id: "msg_1" }), entry("assistant", " then web/chart.svg", { id: "msg_1" }));
    const { messages } = await loadTranscript(sessionId, cwd);
    expect(named(messages)).toEqual([["root.svg", "web/chart.svg"]]);
  });

  it("come with older messages and with an agent's own transcript", async () => {
    write(entry("assistant", "root.svg"), entry("user", "next"), entry("assistant", "Done."));
    expect(named(await loadTranscriptFileAbs(file))).toEqual([["root.svg"], [], []]);
    const tail = await loadTranscript(sessionId, cwd, { tailLines: 1 });
    expect(named((await loadMoreMessages(sessionId, cwd, tail.byteOffset)).messages)).toEqual([["root.svg"], []]);
  });
});
