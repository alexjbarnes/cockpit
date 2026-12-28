// `turnState` and `readLastAssistantText` read the raw transcript: the three
// states a restart can leave a turn in, and the text a resumed run starts
// from. Unlike the chat parser these must see record lines such as
// system/turn_duration, so they are exercised against real files.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readLastAssistantText, turnState } from "@/server/transcript";

let dir: string;
let cwd: string;
let claudeDir: string;
let prevClaudeDir: string | undefined;

const SESSION = "session-1";

function projectDir(): string {
  return path.join(claudeDir, "projects", cwd.replace(/[/.]/g, "-"));
}

function writeTranscript(entries: unknown[], id = SESSION): void {
  mkdirSync(projectDir(), { recursive: true });
  writeFileSync(path.join(projectDir(), `${id}.jsonl`), `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
}

function appendRaw(text: string, id = SESSION): void {
  writeFileSync(path.join(projectDir(), `${id}.jsonl`), text, { flag: "a" });
}

const AT = "2026-01-01T00:00:00.000Z";

const user = (text: string, extra: Record<string, unknown> = {}) => ({
  type: "user",
  message: { role: "user", content: text },
  timestamp: AT,
  ...extra,
});

const toolResult = (toolUseId: string) => ({
  type: "user",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content: "ok" }] },
  timestamp: AT,
});

const assistant = (text: string) => ({
  type: "assistant",
  message: { role: "assistant", content: [{ type: "text", text }] },
  timestamp: AT,
});

/** An assistant entry as the CLI writes it, with why the model stopped. */
const stopped = (text: string, stopReason: string, extra: Record<string, unknown> = {}) => ({
  type: "assistant",
  message: { role: "assistant", content: [{ type: "text", text }], stop_reason: stopReason },
  timestamp: AT,
  ...extra,
});

const turn = (pending?: number) => ({
  type: "system",
  subtype: "turn_duration",
  ...(pending !== undefined ? { pendingBackgroundAgentCount: pending } : {}),
  timestamp: AT,
});

function notice(taskId = "t1"): Record<string, unknown> {
  return {
    type: "attachment",
    timestamp: AT,
    attachment: {
      type: "queued_command",
      commandMode: "task-notification",
      prompt: `<task-notification><task-id>${taskId}</task-id><tool-use-id>tu-${taskId}</tool-use-id><status>completed</status><summary>Done</summary></task-notification>`,
    },
  };
}

beforeEach(() => {
  prevClaudeDir = process.env.CLAUDE_CONFIG_DIR;
  dir = mkdtempSync(path.join(tmpdir(), "cockpit-turn-state-"));
  cwd = path.join(dir, "repo");
  claudeDir = path.join(dir, "claude");
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (prevClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = prevClaudeDir;
});

describe("turnState", () => {
  it("is interrupted when a user prompt is newer than the last completed turn", () => {
    writeTranscript([turn(), assistant("Done."), user("Now do this")]);
    expect(turnState(SESSION, cwd)).toBe("interrupted");
  });

  it("is interrupted when a tool result is newer than the last completed turn", () => {
    writeTranscript([user("Run it"), turn(), assistant("Running."), toolResult("tu-1")]);
    expect(turnState(SESSION, cwd)).toBe("interrupted");
  });

  it("is interrupted when a turn never finished, so there is no turn_duration at all", () => {
    writeTranscript([user("Only prompt"), assistant("Working.")]);
    expect(turnState(SESSION, cwd)).toBe("interrupted");
  });

  it("is none when the turn ended and nothing is pending", () => {
    writeTranscript([user("Hello"), assistant("Hi."), turn()]);
    expect(turnState(SESSION, cwd)).toBe("none");
  });

  it("is waiting when the turn ended with a background agent still running", () => {
    writeTranscript([user("Launch one"), assistant("Launched."), turn(1)]);
    expect(turnState(SESSION, cwd)).toBe("waiting");
  });

  it("is waiting when a task notification arrived after the turn ended", () => {
    writeTranscript([user("Launch one"), assistant("Launched."), turn(), notice()]);
    expect(turnState(SESSION, cwd)).toBe("waiting");
  });

  it("is interrupted when a user turn starts after a task notification", () => {
    writeTranscript([user("Launch one"), turn(1), notice(), user("And now this")]);
    expect(turnState(SESSION, cwd)).toBe("interrupted");
  });

  it("does not treat an older notification as newer than the turn's end", () => {
    writeTranscript([user("Launch one"), notice(), turn()]);
    expect(turnState(SESSION, cwd)).toBe("none");
  });

  it("ignores assistant, progress and sidechain entries after the turn ended", () => {
    writeTranscript([
      user("Go"),
      turn(),
      assistant("Background work."),
      { type: "progress", parentToolUseID: "tu-2", data: {} },
      user("Sidechain prompt", { isSidechain: true }),
    ]);
    expect(turnState(SESSION, cwd)).toBe("none");
  });

  it("ignores a compact summary: it is not a user turn", () => {
    writeTranscript([user("Go"), turn(), { ...user("The summary"), isCompactSummary: true }]);
    expect(turnState(SESSION, cwd)).toBe("none");
  });

  it("ignores a local slash command and its output after the turn ended", () => {
    writeTranscript([
      user("Go"),
      assistant("Done."),
      turn(),
      { type: "system", subtype: "compact_boundary" },
      { ...user("The summary"), isCompactSummary: true },
      { ...user("<local-command-caveat>run locally</local-command-caveat>"), isMeta: true },
      user("<command-name>/compact</command-name>\n<command-message>compact</command-message>"),
      user("<local-command-stdout>Compacted</local-command-stdout>", { repeatsCompactSummary: true }),
      { type: "attachment", attachment: { type: "date" } },
    ]);
    expect(turnState(SESSION, cwd)).toBe("none");
  });

  it("still sees a real prompt after a local command", () => {
    writeTranscript([user("Go"), assistant("Done."), turn(), user("<command-name>/context</command-name>"), user("Now do this")]);
    expect(turnState(SESSION, cwd)).toBe("interrupted");
  });

  it("is not interrupted when the answer was finished and only the record of the turn's end is missing", () => {
    // How every job's and workflow run's session is left: its process goes as
    // soon as the turn ends.
    writeTranscript([user("Go"), stopped("On it.", "tool_use"), toolResult("tu-1"), stopped("Done.", "end_turn")]);
    expect(turnState(SESSION, cwd)).toBe("waiting");
    writeTranscript([
      user("Go"),
      stopped("Done.", "end_turn"),
      { type: "attachment", attachment: { type: "prompt_snapshot" } },
      { type: "system", subtype: "stop_hook_summary" },
    ]);
    expect(turnState(SESSION, cwd)).toBe("waiting");
  });

  it("is interrupted when the model had more to do after what it said", () => {
    writeTranscript([user("Go"), stopped("Let me look.", "tool_use")]);
    expect(turnState(SESSION, cwd)).toBe("interrupted");
  });

  it("is interrupted when a prompt followed the finished answer", () => {
    writeTranscript([user("Go"), stopped("Done.", "end_turn"), user("And now this")]);
    expect(turnState(SESSION, cwd)).toBe("interrupted");
  });

  it("is interrupted when a Stop hook sent the model back to work after its answer", () => {
    const feedback = user("Stop hook feedback:\nWrite the notes too.", { isMeta: true });
    writeTranscript([user("Go"), stopped("Done.", "end_turn"), feedback]);
    expect(turnState(SESSION, cwd)).toBe("interrupted");
    writeTranscript([user("Go"), stopped("Done.", "end_turn"), feedback, stopped("Now it is.", "end_turn")]);
    expect(turnState(SESSION, cwd)).toBe("waiting");
  });

  it("does not take a subagent's finished answer for the turn's", () => {
    writeTranscript([user("Go"), stopped("Found it.", "end_turn", { isSidechain: true })]);
    expect(turnState(SESSION, cwd)).toBe("interrupted");
  });

  it("tolerates a partial last line", () => {
    writeTranscript([user("Go"), turn()]);
    appendRaw('{"type":"user","message":{"role":"user","content":"half');
    expect(turnState(SESSION, cwd)).toBe("none");
  });

  it("still finds the prompt when the cut-off assistant line is partial", () => {
    writeTranscript([user("Go")]);
    appendRaw('{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"half');
    expect(turnState(SESSION, cwd)).toBe("interrupted");
  });

  it("is none when the transcript is missing", () => {
    expect(turnState("never-seen", cwd)).toBe("none");
  });

  it("finds a transcript the CLI moved to another project folder", () => {
    const elsewhere = path.join(claudeDir, "projects", "-a-moved-worktree");
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(path.join(elsewhere, "moved-1.jsonl"), `${JSON.stringify(user("Go"))}\n`);
    expect(turnState("moved-1", cwd)).toBe("interrupted");
  });

  it("reads a turn boundary past a large request record", () => {
    writeTranscript([user("Go"), turn(), assistant("x".repeat(200_000))]);
    expect(turnState(SESSION, cwd)).toBe("none");
  });

  it("reads a dozen turns, judging only the newest one", () => {
    const entries: unknown[] = [];
    for (let i = 0; i < 12; i++) entries.push(user(`Prompt ${i}`), assistant(`Answer ${i}`), turn());
    writeTranscript(entries);
    expect(turnState(SESSION, cwd)).toBe("none");
    writeTranscript([...entries, user("One more")]);
    expect(turnState(SESSION, cwd)).toBe("interrupted");
  });
});

describe("readLastAssistantText", () => {
  it("returns the newest assistant text", () => {
    writeTranscript([assistant("First."), user("Again"), assistant("Second.")]);
    expect(readLastAssistantText(SESSION, cwd)).toBe("Second.");
  });

  it("joins the text blocks of one message and skips tool-only messages", () => {
    writeTranscript([
      assistant("Earlier."),
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu-1", name: "Bash", input: {} }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Line one." },
            { type: "text", text: "Line two." },
          ],
        },
      },
    ]);
    expect(readLastAssistantText(SESSION, cwd)).toBe("Line one.\nLine two.");
  });

  it("is null without a transcript or without assistant text", () => {
    expect(readLastAssistantText("never-seen", cwd)).toBeNull();
    writeTranscript([user("Hello"), toolResult("tu-1")]);
    expect(readLastAssistantText(SESSION, cwd)).toBeNull();
  });
});
