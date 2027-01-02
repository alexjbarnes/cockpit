import { closeSync, createReadStream, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { open, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { v4 as uuidv4 } from "uuid";
import { isCwdIgnored } from "@/lib/ignored-folders";
import { extractTextFiles } from "@/lib/paste-detect";
import { unwrapPastedContent } from "@/lib/pasted-content";
import { mergePromptHistory } from "@/lib/prompt-history";
import { getClaudeDir } from "@/server/paths";
import type {
  ChatMessage,
  ContentBlock,
  DocumentAttachment,
  GlobalSearchResult,
  ImageAttachment,
  SessionGroup,
  SessionInfo,
  ThinkingLevel,
  ToolUse,
} from "@/types";
import { THINKING_LEVELS } from "@/types";
import { findPictures } from "./chat-pictures";
import { debugLog } from "./debug-logger";
import { getDefaults } from "./defaults";
import { getSessionPrefs } from "./session-prefs";

interface TranscriptBlock {
  type: string;
  text?: string;
  thinking?: string;
  signature?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: string | TranscriptBlock[];
  source?: { type: string; media_type?: string; data?: string };
}

interface TranscriptEntry {
  type: string;
  subtype?: string;
  content?: string;
  cwd?: string;
  timestamp?: string;
  isMeta?: boolean;
  /** Written by a background agent, not the main thread: not a turn boundary. */
  isSidechain?: boolean;
  /** On a system/turn_duration record: agents still running when it ended. */
  pendingBackgroundAgentCount?: number;
  /** Set on the user message Claude Code writes when it compacts a previous
   *  context: the summary is not a prompt the user typed. */
  isCompactSummary?: boolean;
  /** Set on the record carrying the CLI's compaction command output: also not
   *  a prompt, and it can follow the summary as a separate user entry. */
  repeatsCompactSummary?: boolean;
  uuid?: string;
  message?: {
    id?: string;
    role?: string;
    content?: string | TranscriptBlock[];
    model?: string;
    /** On an assistant entry: why the model stopped there. Every entry of one
     *  message carries the same, since they are written once it is complete. */
    stop_reason?: string | null;
    usage?: { output_tokens?: number };
  };
  /** An "attachment" entry's payload, such as a queued_command (see humanQueuedPrompt). */
  attachment?: QueuedCommandAttachment;
  /** A "queue-operation" entry's operation: enqueue, remove or dequeue. */
  operation?: string;
  parentToolUseID?: string;
  data?: {
    message?: {
      type?: string;
      message?: {
        role?: string;
        content?: string | TranscriptBlock[];
      };
    };
  };
}

interface QueuedCommandAttachment {
  type?: string;
  prompt?: unknown;
  commandMode?: string;
  origin?: { kind?: string };
  /** The CLI's own summary of a finished background task. */
  usage?: { totalTokens?: number; toolUses?: number; durationMs?: number };
  timestamp?: string;
}

/** A background-task notice the CLI writes into the transcript. The same
 *  attachment type carries the user's mid-turn messages; only this commandMode
 *  is the CLI reporting that a task finished. */
export interface TaskNotification {
  taskId: string;
  toolUseId: string;
  status: "completed" | "failed" | "stopped" | "killed";
  summary?: string;
  result?: string;
  tokens?: number;
  toolUses?: number;
  durationMs?: number;
  /** When the CLI wrote the notice, from the entry's timestamp. */
  at: number;
}

const TASK_NOTIFICATION_STATUSES = new Set<TaskNotification["status"]>(["completed", "failed", "stopped", "killed"]);

/** The CLI writes XML-escaped text: an agent summary with "&" arrives as
 *  `&amp;`, and a background command's "2>&1" as `2&gt;&amp;1`. */
function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (whole, hex: string) => codepointToString(Number.parseInt(hex, 16), whole))
    .replace(/&#(\d+);/g, (whole, dec: string) => codepointToString(Number(dec), whole))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function codepointToString(codepoint: number, fallback: string): string {
  if (!Number.isFinite(codepoint) || codepoint < 0 || codepoint > 0x10ffff) return fallback;
  try {
    return String.fromCodePoint(codepoint);
  } catch {
    return fallback;
  }
}

function xmlTag(xml: string, tag: string): string | undefined {
  const match = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  const value = match?.[1].trim();
  return value ? decodeXmlEntities(value) : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function countFrom(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** A timestamp as milliseconds, or 0 for a missing or malformed one. Zero is
 *  stable across the watcher's repeated tail reads; "now" would beat the
 *  watermark on every read and could resurrect a cleared row. */
function parseTimestamp(value: string | undefined): number {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * The notification a `task-notification` entry carries, or null for any other
 * entry or an unreadable block.
 *
 * The CLI writes the notice in one of three shapes. Mid-turn it is a queued
 * command attachment (commandMode "task-notification") whose prompt is an XML
 * block, with the same usage numbers beside it. When it arrives after the
 * turn ended, it is the user entry that re-enters the turn, with the XML as
 * its string content and the usage only inside the block. A notice the CLI
 * queued but never delivered (the user interrupted the turn) remains as a
 * queue-operation enqueue. All are read here; the attachment's usage wins when
 * more than one form is present, and the watermark dedupes them.
 */
export function parseTaskNotification(entry: TranscriptEntry): TaskNotification | null {
  let prompt: string;
  let attachmentUsage: QueuedCommandAttachment["usage"];
  let at: number;
  const attachment = entry.attachment;
  const queued =
    entry.type === "queue-operation" && entry.operation === "enqueue" && typeof entry.content === "string" ? entry.content : null;
  if (attachment?.commandMode === "task-notification" && typeof attachment.prompt === "string") {
    prompt = attachment.prompt;
    attachmentUsage = attachment.usage;
    at = parseTimestamp(entry.timestamp ?? attachment.timestamp);
  } else if (
    entry.type === "user" &&
    !entry.isMeta &&
    typeof entry.message?.content === "string" &&
    entry.message.content.trimStart().startsWith("<task-notification>")
  ) {
    prompt = entry.message.content;
    at = parseTimestamp(entry.timestamp);
  } else if (queued?.trimStart().startsWith("<task-notification>")) {
    prompt = queued;
    at = parseTimestamp(entry.timestamp);
  } else {
    return null;
  }
  const taskId = xmlTag(prompt, "task-id");
  if (!taskId) return null;
  const status = xmlTag(prompt, "status");
  if (!status || !TASK_NOTIFICATION_STATUSES.has(status as TaskNotification["status"])) return null;

  // The real <usage> comes after <result>, which is arbitrary agent text: take
  // the last block so a report that quotes a usage block cannot spoof it.
  const usageXml = [...prompt.matchAll(/<usage>([\s\S]*?)<\/usage>/g)].at(-1)?.[1];
  const tokens = finiteNumber(attachmentUsage?.totalTokens) ?? (usageXml ? countFrom(xmlTag(usageXml, "subagent_tokens")) : undefined);
  const toolUses = finiteNumber(attachmentUsage?.toolUses) ?? (usageXml ? countFrom(xmlTag(usageXml, "tool_uses")) : undefined);
  const durationMs = finiteNumber(attachmentUsage?.durationMs) ?? (usageXml ? countFrom(xmlTag(usageXml, "duration_ms")) : undefined);

  return {
    taskId,
    toolUseId: xmlTag(prompt, "tool-use-id") ?? taskId,
    status: status as TaskNotification["status"],
    summary: xmlTag(prompt, "summary"),
    result: xmlTag(prompt, "result"),
    tokens,
    toolUses,
    durationMs,
    at,
  };
}

/** What a restart left a session's turn in. */
export type TurnState = "interrupted" | "waiting" | "none";

/**
 * Typed into a restored session whose turn a restart cut short. `--resume`
 * plus this prompt makes the CLI write the missing tool result itself and
 * carry on; the alternative, CLAUDE_CODE_RESUME_INTERRUPTED_TURN, rebuilds the
 * original request and can re-run an interrupted side-effecting tool call.
 */
export const CONTINUATION_PROMPT = "Continue from where you left off.";

/**
 * Visit a file's lines newest first, without the chat-line filter
 * `readChatLinesBefore` applies: turn records (`system/turn_duration`) are not
 * chat lines, and they are exactly what this scan looks for. Reads backwards
 * in growing chunks and stops as soon as `visit` returns true. A partial line
 * at the append end is visited and fails to parse, which is harmless.
 */
function scanRawLinesBackwards(filePath: string, visit: (line: string) => boolean): void {
  const fd = openSync(filePath, "r");
  try {
    let cursor = fstatSync(fd).size;
    let pending = Buffer.alloc(0);
    let chunkSize = INITIAL_CHUNK_SIZE;
    while (cursor > 0) {
      const readSize = Math.min(chunkSize, cursor);
      cursor -= readSize;
      const chunk = Buffer.alloc(readSize);
      readSync(fd, chunk, 0, readSize, cursor);
      pending = Buffer.concat([chunk, pending]);
      let lineEnd = pending.length;
      while (lineEnd > 0) {
        const newline = pending.lastIndexOf(0x0a, lineEnd - 1);
        if (newline === -1) break;
        const line = pending
          .subarray(newline + 1, lineEnd)
          .toString("utf-8")
          .replace(/\r$/, "");
        if (visit(line)) return;
        lineEnd = newline;
      }
      pending = pending.subarray(0, lineEnd);
      chunkSize = Math.min(chunkSize * 2, MAX_CHUNK_SIZE);
    }
    if (pending.length > 0) visit(pending.toString("utf-8").replace(/\r$/, ""));
  } finally {
    closeSync(fd);
  }
}

/**
 * A slash command the CLI ran locally (`/compact`, `/context`, `/clear`), or
 * its output. The CLI records these as user entries, but they do not open a
 * model turn, so a restart must not read one as an interrupted turn.
 */
function isLocalCommandEntry(entry: TranscriptEntry): boolean {
  const text = (userEntryText(entry.message?.content) ?? "").trimStart();
  return (
    text.startsWith("<command-name>") ||
    text.startsWith("<command-message>") ||
    text.startsWith("<command-args>") ||
    text.startsWith("<local-command-stdout>") ||
    text.startsWith("<local-command-caveat>")
  );
}

/** The CLI's own message to the model when a Stop hook refuses to let it stop. */
function isStopHookFeedback(entry: TranscriptEntry): boolean {
  return entry.type === "user" && entry.isMeta === true && !!userEntryText(entry.message?.content)?.startsWith("Stop hook feedback");
}

/**
 * Whether a restart left the session mid-turn, and how it should be brought
 * back. Read from the raw transcript, in file order, newest first:
 *
 * - A conversation line newer than the newest `turn_duration` means a user
 *   turn was under way when the process went: `interrupted`. A task
 *   notification is background evidence, not a user turn, a local slash
 *   command is not a prompt, and progress and sidechain entries belong to
 *   background agents, so none of them count as that line.
 * - An answer the model finished, newer than both, means the turn was over and
 *   only the CLI's record of that is missing: its process was stopped in the
 *   moment between the two, as a job's or a workflow run's always is. Nothing
 *   says what it still had running, so it is `waiting`. Unless a Stop hook
 *   sent the model back to work after that answer: the turn had gone on.
 * - Otherwise the newest turn ended. If it ended with a background agent
 *   still running, or a task notification arrived after it, the result is
 *   waiting to be collected: `waiting`.
 * - Anything else, including a missing transcript, is `none`.
 *
 * Scanning newest first makes the ordering exact and cheap: the first
 * conversation line met is newer than any turn_duration not yet seen, and the
 * first turn_duration met is the newest.
 */
export function turnState(cliSessionId: string, cwd: string): TurnState {
  const filePath = getTranscriptPath(cliSessionId, cwd);
  if (!existsSync(filePath)) return "none";
  let sawConversation = false;
  let sawNotification = false;
  let sentBack = false;
  let state: TurnState | null = null;
  try {
    scanRawLinesBackwards(filePath, (line) => {
      let entry: TranscriptEntry;
      try {
        entry = JSON.parse(line);
      } catch {
        return false;
      }
      if (entry.type === "system" && entry.subtype === "turn_duration") {
        const pending = finiteNumber(entry.pendingBackgroundAgentCount) ?? 0;
        state = pending > 0 || sawNotification ? "waiting" : "none";
        return true;
      }
      if (parseTaskNotification(entry)) {
        sawNotification = true;
        return false;
      }
      if (entry.type === "assistant" && !entry.isSidechain && entry.message?.stop_reason === "end_turn") {
        state = sentBack ? "interrupted" : "waiting";
        return true;
      }
      if (isStopHookFeedback(entry)) sentBack = true;
      // Tool results are user entries too. The compact summary is CLI-written,
      // a sidechain or meta entry is not a prompt anyone sent, and a local slash
      // command is a command, not a turn.
      if (
        entry.type === "user" &&
        entry.message &&
        !entry.isSidechain &&
        !entry.isMeta &&
        !entry.isCompactSummary &&
        !entry.repeatsCompactSummary &&
        !isLocalCommandEntry(entry)
      ) {
        sawConversation = true;
        state = "interrupted";
        return true;
      }
      return false;
    });
  } catch {
    return "none";
  }
  return state ?? (sawConversation ? "interrupted" : "none");
}

/**
 * The newest assistant text in the transcript, for a run that is being
 * resumed: its pre-restart message may be the only one this process's stream
 * will ever see, and reaching an idle without any text would otherwise look
 * like a turn that never completed. Null when the window has none.
 */
export function readLastAssistantText(cliSessionId: string, cwd: string): string | null {
  const filePath = getTranscriptPath(cliSessionId, cwd);
  if (!existsSync(filePath)) return null;
  let found: string | null = null;
  try {
    scanRawLinesBackwards(filePath, (line) => {
      let entry: TranscriptEntry;
      try {
        entry = JSON.parse(line);
      } catch {
        return false;
      }
      if (entry.type !== "assistant" || !entry.message) return false;
      const content = entry.message.content;
      let text = "";
      if (typeof content === "string") text = content;
      else if (Array.isArray(content)) {
        text = content
          .filter((b) => b.type === "text" && typeof b.text === "string")
          .map((b) => b.text)
          .join("\n");
      }
      text = text.trim();
      if (!text) return false;
      found = text;
      return true;
    });
  } catch {
    return null;
  }
  return found;
}

/**
 * The text of a message the user sent while Claude was working, or null for
 * any other attachment.
 *
 * The CLI holds a message typed mid-turn in its own queue and hands it to the
 * model with the next tool result. It records the handover as an attachment of
 * type queued_command, placed where the message was read, and writes no user
 * entry for it. The same attachment type carries the CLI's own background-task
 * notices, which have a different commandMode and are not the user's words.
 */
function humanQueuedPrompt(attachment: QueuedCommandAttachment | undefined): string | null {
  if (attachment?.type !== "queued_command" || attachment.commandMode !== "prompt") return null;
  if (typeof attachment.prompt !== "string") return null;
  if (attachment.origin?.kind && attachment.origin.kind !== "human") return null;
  return attachment.prompt;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: a stray NAK from the clear-line write must not defeat the match
const CONTROL_OR_WHITESPACE = /[\x00-\x1f\s]+/g;

/**
 * A message's text reduced to what survives the CLI's handling of it, for
 * telling whether a message cockpit typed is the one a transcript entry holds.
 * The CLI may wrap a paste in <pasted_content> tags, and a stray control byte
 * from the clear-line keystroke can land ahead of the text.
 */
export function promptMatchKey(text: string): string {
  return unwrapPastedContent(text).replace(CONTROL_OR_WHITESPACE, " ").trim();
}

function userEntryText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  if (content.some((b) => b?.type === "tool_result")) return null;
  const text = content
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
  return text || null;
}

/** The user's messages in part of a transcript, each as its promptMatchKey. */
export interface TranscriptPrompts {
  /** Put in the CLI's queue: it logs an enqueue the moment a message typed
   *  mid-turn is submitted. */
  queued: string[];
  /** Handed to the model inside a turn already under way (queued_command). */
  absorbed: string[];
  /** Prompts that opened a turn of their own. */
  opened: string[];
}

function collectPrompts(line: string, prompts: TranscriptPrompts): void {
  if (!line.includes('"user"') && !line.includes('"queued_command"') && !line.includes('"queue-operation"')) return;
  let entry: TranscriptEntry;
  try {
    entry = JSON.parse(line);
  } catch {
    return;
  }
  if (entry.type === "queue-operation") {
    if (entry.operation === "enqueue" && typeof entry.content === "string") prompts.queued.push(promptMatchKey(entry.content));
  } else if (entry.type === "attachment") {
    const text = humanQueuedPrompt(entry.attachment);
    if (text) prompts.absorbed.push(promptMatchKey(text));
  } else if (entry.type === "user" && !entry.isMeta) {
    const text = userEntryText(entry.message?.content);
    if (text) prompts.opened.push(promptMatchKey(text));
  }
}

/**
 * Follows a session's transcript forward from where the file ends when it is
 * made, picking out the user's messages in whatever has been added since the
 * last look.
 *
 * Forward from an offset rather than a tail, because every request the CLI
 * makes logs its whole prompt as one line of some 200KB: a tail of any fixed
 * size holds little more than the latest of those. Synchronous, for use from
 * hook handlers.
 */
export class TranscriptPromptFollower {
  private offset: number;
  private partial: Buffer = Buffer.alloc(0);

  constructor(
    private readonly sessionId: string,
    private readonly cwd: string,
  ) {
    let size = 0;
    try {
      size = statSync(getTranscriptPath(sessionId, cwd)).size;
    } catch {
      // no transcript yet: follow it from its first line
    }
    this.offset = size;
  }

  readNew(): TranscriptPrompts {
    const prompts: TranscriptPrompts = { queued: [], absorbed: [], opened: [] };
    let fd: number;
    try {
      fd = openSync(getTranscriptPath(this.sessionId, this.cwd), "r");
    } catch {
      return prompts;
    }
    try {
      const size = fstatSync(fd).size;
      // Shorter than what was read means a different file: start it afresh.
      if (size < this.offset) {
        this.offset = 0;
        this.partial = Buffer.alloc(0);
      }
      if (size === this.offset) return prompts;
      const added = Buffer.alloc(size - this.offset);
      readSync(fd, added, 0, added.length, this.offset);
      this.offset = size;
      const chunk = this.partial.length > 0 ? Buffer.concat([this.partial, added]) : added;
      // Only whole lines are read. A newline byte never occurs inside a UTF-8
      // sequence, so splitting the bytes there cannot cut a character in two.
      const end = chunk.lastIndexOf(0x0a);
      this.partial = Buffer.from(chunk.subarray(end + 1));
      if (end === -1) return prompts;
      for (const line of chunk.subarray(0, end).toString("utf8").split("\n")) collectPrompts(line, prompts);
      return prompts;
    } finally {
      closeSync(fd);
    }
  }
}

function projectTranscriptPath(sessionId: string, cwd: string): string {
  const projectKey = cwd.replace(/[/.]/g, "-");
  return path.join(getClaudeDir(), "projects", projectKey, `${sessionId}.jsonl`);
}

/**
 * The file a session's transcript is in: the project folder for `cwd`, unless
 * the CLI has moved it. Entering a worktree moves the session's transcript to
 * the worktree's project folder, so a transcript missing from its folder is
 * looked for by its file name, which is the session id.
 */
export function getTranscriptPath(sessionId: string, cwd: string): string {
  const expected = projectTranscriptPath(sessionId, cwd);
  if (existsSync(expected)) return expected;
  return findMovedTranscript(sessionId) ?? expected;
}

// Keyed by Claude directory and session id. A search that found nothing is
// not repeated for a moment, since a new session's transcript is missing
// until its first turn and callers poll for it.
const movedTranscripts = new Map<string, string>();
const missingAt = new Map<string, number>();
const MISSING_RECHECK_MS = 2000;

function searchKey(sessionId: string): string {
  return `${path.join(getClaudeDir(), "projects")}\0${sessionId}`;
}

function findMovedTranscript(sessionId: string): string | null {
  const projectsDir = path.join(getClaudeDir(), "projects");
  const key = searchKey(sessionId);
  const known = movedTranscripts.get(key);
  if (known !== undefined) {
    if (existsSync(known)) return known;
    movedTranscripts.delete(key);
  }
  const missedAt = missingAt.get(key);
  if (missedAt !== undefined && Date.now() - missedAt < MISSING_RECHECK_MS) return null;
  let dirs: string[] = [];
  try {
    dirs = readdirSync(projectsDir);
  } catch {}
  for (const dir of dirs) {
    const candidate = path.join(projectsDir, dir, `${sessionId}.jsonl`);
    if (existsSync(candidate)) {
      movedTranscripts.set(key, candidate);
      missingAt.delete(key);
      return candidate;
    }
  }
  missingAt.set(key, Date.now());
  return null;
}

/** Whether a session has a conversation on disk. Always looks, however lately a
 *  search failed: a session wrongly said to have none is started as a new one,
 *  and forgets what was in it. */
export function transcriptExists(sessionId: string, cwd: string): boolean {
  missingAt.delete(searchKey(sessionId));
  return existsSync(getTranscriptPath(sessionId, cwd));
}

export async function deleteTranscript(sessionId: string, cwd: string): Promise<boolean> {
  const fp = getTranscriptPath(sessionId, cwd);
  if (!existsSync(fp)) return false;
  await unlink(fp);
  return true;
}

export function countTranscriptMessages(sessionId: string, cwd: string): number {
  const fp = getTranscriptPath(sessionId, cwd);
  if (!existsSync(fp)) return 0;
  try {
    const raw = readFileSync(fp, "utf-8");
    let count = 0;
    for (const line of raw.split("\n")) {
      if (line.includes('"role"') && (line.includes('"assistant"') || line.includes('"user"'))) {
        count++;
      }
    }
    return count;
  } catch {
    return 0;
  }
}

const CLI_XML_RE =
  /<(?:task-notification|local-command-caveat|local-command-stdout|system-reminder)[^>]*>[\s\S]*?<\/(?:task-notification|local-command-caveat|local-command-stdout|system-reminder)>[\s\S]*/g;

function stripCommandXml(raw: string): string {
  // A multi-line message is typed into the CLI as a bracketed paste, which it
  // may store wrapped in <pasted_content> tags. Every caller here wants the
  // text as the user typed it, so the wrapper comes off before anything else.
  const text = unwrapPastedContent(raw);
  const trimmed = text.trimStart();
  if (trimmed.startsWith("<task-notification>")) return "";
  if (trimmed.startsWith("<local-command-caveat>")) return "";
  if (trimmed.startsWith("<local-command-stdout>")) return "";
  if (trimmed.startsWith("<command-name>") || trimmed.startsWith("<command-message>") || trimmed.startsWith("<command-args>")) {
    const match = trimmed.match(/<command-name>(\/[^<]+)<\/command-name>/);
    if (!match) return "";
    const name = match[1].trim();
    if (name === "/compact") return "";
    // Reconstruct the command as typed (name + args). Dropping the args left the
    // transcript copy ("/cmd") mismatched against the optimistic bubble ("/cmd args"),
    // which duplicated the message until reload; it also hid the args from the user.
    const argsMatch = trimmed.match(/<command-args>([\s\S]*?)<\/command-args>/);
    const args = argsMatch ? argsMatch[1].trim() : "";
    return args ? `${name} ${args}` : name;
  }
  return text;
}

function stripCliXml(text: string): string {
  return text.replace(CLI_XML_RE, "").trim();
}

const INITIAL_CHUNK_SIZE = 64 * 1024; // 64KB
const MAX_CHUNK_SIZE = 4 * 1024 * 1024;

/** Entry types parseLines builds the chat from. A queue-operation line can
 *  hold a task notification the CLI queued but never delivered; it produces no
 *  message of its own. */
const CHAT_ENTRY_TYPES = new Set(["user", "assistant", "attachment", "system", "progress", "result", "queue-operation"]);
const LEADING_TYPE_RE = /^\{"type":"([^"]*)"/;

/**
 * Whether a transcript line can add to the chat. The CLI writes two kinds of
 * line: conversation entries (user, assistant, attachment, system), which open
 * with "parentUuid", and session records (each API request and its blobs, the
 * title, the mode, file history), which open with their type. One API request
 * can write hundreds of record lines, so a tail counted in raw lines can hold no
 * messages at all. Only the opening bytes are decoded, since a request record
 * runs to 140KB.
 */
function isChatLine(line: Buffer): boolean {
  const type = LEADING_TYPE_RE.exec(line.subarray(0, 64).toString("utf-8"))?.[1];
  return type === undefined || CHAT_ENTRY_TYPES.has(type);
}

/**
 * Up to `targetCount` chat lines ending at byte `end`, read backwards in growing
 * chunks. Record lines are passed over without counting. `start` is the exact
 * byte offset of the earliest line passed, so the next page reads from there;
 * 0 means the file's start was reached.
 */
async function readChatLinesBefore(filePath: string, end: number, targetCount: number): Promise<{ lines: string[]; start: number }> {
  const lines: string[] = [];
  const fh = await open(filePath, "r");
  try {
    let start = end;
    const take = (line: Buffer, at: number): boolean => {
      start = at;
      if (line.length > 0 && isChatLine(line)) {
        const text = line.toString("utf-8").replace(/\r$/, "");
        if (text.trim()) lines.push(text);
      }
      return lines.length >= targetCount;
    };

    // `pending` holds read bytes not yet split into lines: it starts at
    // `cursor` and ends where the last line taken began.
    let cursor = end;
    let pending = Buffer.alloc(0);
    let chunkSize = INITIAL_CHUNK_SIZE;
    while (cursor > 0) {
      const readSize = Math.min(chunkSize, cursor);
      cursor -= readSize;
      const chunk = Buffer.alloc(readSize);
      await fh.read(chunk, 0, readSize, cursor);
      pending = Buffer.concat([chunk, pending]);

      let lineEnd = pending.length;
      while (lineEnd > 0) {
        const newline = pending.lastIndexOf(0x0a, lineEnd - 1);
        if (newline === -1) break;
        if (take(pending.subarray(newline + 1, lineEnd), cursor + newline + 1)) return { lines: lines.reverse(), start };
        lineEnd = newline;
      }
      pending = pending.subarray(0, lineEnd);
      chunkSize = Math.min(chunkSize * 2, MAX_CHUNK_SIZE);
    }
    take(pending, 0);
    return { lines: lines.reverse(), start: 0 };
  } finally {
    await fh.close();
  }
}

async function readTailLines(filePath: string, targetCount: number): Promise<{ lines: string[]; byteOffset: number; totalSize: number }> {
  const fileStat = await stat(filePath);
  const totalSize = fileStat.size;
  if (totalSize === 0) return { lines: [], byteOffset: 0, totalSize };
  const { lines, start } = await readChatLinesBefore(filePath, totalSize, targetCount);
  return { lines, byteOffset: start, totalSize };
}

export async function readMoreLines(
  filePath: string,
  byteOffset: number,
  targetCount: number,
): Promise<{ lines: string[]; newByteOffset: number }> {
  if (byteOffset <= 0) return { lines: [], newByteOffset: 0 };
  const { lines, start } = await readChatLinesBefore(filePath, byteOffset, targetCount);
  return { lines, newByteOffset: start };
}

/**
 * Parses a page, reading further back while it makes no message and more of the
 * file remains. Attachments and tool results alone show nothing, and an empty
 * page leaves the chat nothing to page back from.
 */
async function parsePage(
  filePath: string,
  lines: string[],
  byteOffset: number,
  pageLines: number,
): Promise<{
  messages: ChatMessage[];
  lastUsage: { used: number; total: number } | null;
  taskNotifications: TaskNotification[];
  agentsKilledAt?: number;
  lines: string[];
  byteOffset: number;
}> {
  let parsed = parseLines(lines);
  while (parsed.messages.length === 0 && byteOffset > 0) {
    const more = await readMoreLines(filePath, byteOffset, pageLines);
    lines = [...more.lines, ...lines];
    byteOffset = more.newByteOffset;
    parsed = parseLines(lines);
  }
  return { ...parsed, lines, byteOffset };
}

export async function loadLastUsage(sessionId: string, cwd: string): Promise<{ used: number; total: number } | null> {
  const fp = getTranscriptPath(sessionId, cwd);
  if (!existsSync(fp)) return null;

  const raw = await readFile(fp, "utf-8");
  const lines = raw.split(/\r?\n/).filter((l) => l.trim());

  let lastUsage: { used: number; total: number } | null = null;
  let contextWindowSize = 200_000;

  // Scan backwards for the most recent result event with modelUsage to get contextWindow
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const entry = JSON.parse(lines[i]);
      if (entry.type === "result" && entry.modelUsage) {
        for (const model of Object.values(entry.modelUsage) as Record<string, number>[]) {
          if (model.contextWindow && model.contextWindow > 0) {
            contextWindowSize = model.contextWindow;
            break;
          }
        }
        break;
      }
    } catch {}
  }

  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const entry = JSON.parse(lines[i]);
      // Stop at a compaction boundary: anything before it predates the live
      // window. Reaching it without an assistant turn means there is no
      // post-compaction usage yet, so leave lastUsage null.
      if (entry.type === "system" && entry.subtype === "compact_boundary") break;
      if (entry.type === "assistant" && entry.message?.usage) {
        const u = entry.message.usage;
        const used = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
        // Skip all-zero usage from an interrupted/cancelled turn; keep scanning
        // back for the last real reading rather than reporting 0.
        if (used > 0) {
          lastUsage = { used, total: contextWindowSize };
          break;
        }
      }
    } catch {}
  }
  return lastUsage;
}

/** Cumulative token spend for a session, in Anthropic's four categories. */
export interface TokenTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreate: number;
}

/**
 * Sum a session's whole token spend from its transcript.
 *
 * SessionManager keeps a running `totalTokens`, but it only ever filled for
 * stream-runtime sessions — it is driven by onRawLine, which the PTY adapter
 * never calls — so /cost reported four zeros for every session on the default
 * runtime. The transcript is the one record that has the numbers regardless of
 * runtime, and it survives a restart, which an in-memory counter does not.
 *
 * Deliberately NOT reset at a compaction boundary: those tokens were still paid
 * for, unlike the live window that lastUsage tracks. Subagent turns live in
 * their own files under `<session>/subagents/`, so this is main-thread spend.
 */
export async function sumTranscriptUsage(sessionId: string, cwd: string): Promise<TokenTotals> {
  const totals: TokenTotals = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 };
  const fp = getTranscriptPath(sessionId, cwd);
  if (!existsSync(fp)) return totals;
  const raw = await readFile(fp, "utf-8");
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.type !== "assistant" || !entry.message?.usage) continue;
      // Synthetic turns (a local command like /context) carry all-zero usage.
      if (entry.message.model === "<synthetic>") continue;
      const u = entry.message.usage;
      totals.input += u.input_tokens || 0;
      totals.output += u.output_tokens || 0;
      totals.cacheRead += u.cache_read_input_tokens || 0;
      totals.cacheCreate += u.cache_creation_input_tokens || 0;
    } catch {
      // not valid JSON, ignore
    }
  }
  return totals;
}

export interface TranscriptResult {
  messages: ChatMessage[];
  byteOffset: number;
  totalSize: number;
  lastUsage: { used: number; total: number } | null;
  /** Completed, failed, stopped or killed background tasks the CLI reported in
   *  the parsed window. */
  taskNotifications: TaskNotification[];
  /** The newest `system/agents_killed` marker, if the window holds one. */
  agentsKilledAt?: number;
}

// CLI local commands (e.g. /context) emit ANSI-colored output. Strip escape
// sequences so the transcript renders clean text instead of raw codes.
// biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI escape sequences
const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, "");
}

// Adaptive-thinking models (Fable especially) can emit several thinking blocks
// in one turn. The CLI writes each as its own JSONL entry under a single
// message.id with a distinct signature, so the merge below would otherwise stack
// them; rendered as omitted-display empty strips they read as duplicates. Collapse
// adjacent thinking blocks into one, matching the live stream path
// (use-session.ts assistant:thinking). No-op for models that emit a single
// thinking block per turn (e.g. Opus), and non-adjacent thinking (interleaved
// around tool calls) is preserved.
function pushBlockCoalescingThinking(target: ContentBlock[], block: ContentBlock): void {
  if (block.type === "thinking") {
    const last = target[target.length - 1];
    if (last && last.type === "thinking") {
      last.text = last.text && block.text ? `${last.text}\n\n${block.text}` : last.text + block.text;
      if (block.redacted) last.redacted = true;
      if (block.durationMs) last.durationMs = block.durationMs;
      return;
    }
  }
  target.push(block);
}

/** The level this turn ran at. The CLI records it per assistant entry as
 *  perTurnEffort, which is the only place the level is written down: nothing in
 *  the session's own settings says what a subagent was launched with, since an
 *  agent inherits the session's level unless the launch overrode it. */
function effortOf(entry: TranscriptEntry): ThinkingLevel | undefined {
  const value = (entry as unknown as Record<string, unknown>).perTurnEffort;
  return typeof value === "string" && THINKING_LEVELS.includes(value as ThinkingLevel) ? (value as ThinkingLevel) : undefined;
}

function parseLines(lines: string[]): {
  messages: ChatMessage[];
  lastUsage: { used: number; total: number } | null;
  taskNotifications: TaskNotification[];
  agentsKilledAt?: number;
} {
  const messages: ChatMessage[] = [];
  const messageById = new Map<string, ChatMessage>();
  const toolUseMap = new Map<string, ToolUse>();
  // Ids of user messages already emitted. A compacted transcript re-logs earlier
  // turns under the SAME entry uuid; without this they would render as duplicate
  // bubbles (the id falls back to entry.uuid, so the re-log collides and is skipped).
  const seenUserIds = new Set<string>();
  const taskNotifications: TaskNotification[] = [];
  let agentsKilledAt: number | undefined;
  let lastUserOrToolResultTs = 0;
  let lastUsage: { used: number; total: number } | null = null;
  let contextWindowSize = 200_000;

  for (const line of lines) {
    let entry: TranscriptEntry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }

    // The CLI reports a finished task either as an attachment or as the user
    // entry that re-enters an idle turn; collect it before either is handled
    // as conversation content.
    const notification = parseTaskNotification(entry);
    if (notification) taskNotifications.push(notification);

    // Extract usage data as we parse
    if (entry.type === "result") {
      const modelUsage = (entry as unknown as Record<string, unknown>).modelUsage as Record<string, Record<string, number>> | undefined;
      if (modelUsage) {
        for (const model of Object.values(modelUsage)) {
          if (model.contextWindow && model.contextWindow > 0) {
            contextWindowSize = model.contextWindow;
            break;
          }
        }
      }
      continue;
    }
    if (entry.type === "assistant" && entry.message) {
      const usage = (entry.message as Record<string, unknown>).usage as Record<string, number> | undefined;
      if (usage) {
        const used = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
        // Ignore all-zero usage: an interrupted/cancelled turn (Stop, killed
        // process) writes an assistant message with a zeroed usage block that is
        // not a real context reading and would otherwise wipe the gauge to 0.
        if (used > 0) lastUsage = { used, total: contextWindowSize };
      }
    }

    // Attach sub-agent tool calls as children of their parent Agent tool
    if (entry.type === "progress" && entry.parentToolUseID) {
      const parentTool = toolUseMap.get(entry.parentToolUseID);
      if (!parentTool) continue;

      const innerMsg = entry.data?.message;
      const content = innerMsg?.message?.content;
      if (!innerMsg || !Array.isArray(content)) continue;

      if (innerMsg.type === "assistant") {
        if (!parentTool.children) parentTool.children = [];
        for (const block of content) {
          if (block.type === "tool_use") {
            const child: ToolUse = {
              id: block.id || uuidv4(),
              name: block.name || "unknown",
              input: block.input ? JSON.stringify(block.input) : "",
              output: "",
              status: "running",
            };
            parentTool.children.push(child);
            toolUseMap.set(child.id, child);
          }
        }
      } else if (innerMsg.type === "user") {
        for (const tr of content) {
          if (tr.type !== "tool_result") continue;
          const tool = toolUseMap.get(tr.tool_use_id || "");
          if (tool) {
            tool.output = extractOutput(tr);
            const images = extractToolImages(tr);
            if (images.length > 0) tool.images = images;
            tool.status = "done";
          }
        }
      }

      continue;
    }

    // Skip meta messages (slash command caveats, etc.)
    if (entry.isMeta) continue;

    if (entry.type === "attachment") {
      const prompt = humanQueuedPrompt(entry.attachment);
      if (prompt === null) continue;
      const { cleaned, textFiles } = extractTextFiles(stripCommandXml(prompt));
      const id = entry.uuid || uuidv4();
      if ((cleaned || textFiles.length > 0) && !seenUserIds.has(id)) {
        seenUserIds.add(id);
        messages.push({
          id,
          role: "user",
          content: cleaned,
          toolUses: [],
          blocks: [],
          timestamp: entry.timestamp ? new Date(entry.timestamp).getTime() : Date.now(),
          textFiles: textFiles.length > 0 ? textFiles : undefined,
        });
      }
      continue;
    }

    if (entry.type === "system" && entry.subtype === "local_command" && entry.content) {
      const rawContent = entry.content as string;
      const match = rawContent.match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/);
      const text = stripAnsi(match ? match[1].trim() : rawContent);
      if (text) {
        messages.push({
          id: entry.uuid || uuidv4(),
          role: "assistant",
          content: text,
          toolUses: [],
          blocks: [{ type: "text", text }],
          timestamp: entry.timestamp ? new Date(entry.timestamp).getTime() : Date.now(),
        });
      }
      continue;
    }

    if (entry.type === "system" && entry.subtype === "agents_killed") {
      // CLI 2.1.326 names no ids here, so this is "every running agent is
      // gone". Phase 5 applies it; collecting the newest marker is enough now.
      agentsKilledAt = parseTimestamp(entry.timestamp);
      continue;
    }

    if (entry.type === "system" && entry.subtype === "compact_boundary") {
      // Compaction discards prior context, so usage from messages before this
      // boundary no longer reflects the live window. Reset so lastUsage tracks
      // only post-compaction turns (null until the next assistant message),
      // otherwise the PTY transcript watcher re-emits the stale pre-compaction
      // total and clobbers the post-compact estimate.
      lastUsage = null;
      messages.push({
        // Stable across parses, so a page that keeps older messages holds one marker.
        id: "compact-" + (entry.uuid || uuidv4()),
        role: "system",
        content: "__compacted__",
        toolUses: [],
        blocks: [],
        timestamp: entry.timestamp ? new Date(entry.timestamp).getTime() : Date.now(),
      });
      continue;
    }

    if (entry.type === "user" && entry.message) {
      if (entry.timestamp) lastUserOrToolResultTs = new Date(entry.timestamp).getTime();
      const content = entry.message.content;

      if (typeof content === "string") {
        const stripped = stripCommandXml(content);
        if (stripped) {
          const { cleaned, textFiles } = extractTextFiles(stripped);
          if (cleaned || textFiles.length > 0) {
            const id = entry.message.id || entry.uuid || uuidv4();
            if (!seenUserIds.has(id)) {
              seenUserIds.add(id);
              messages.push({
                id,
                role: "user",
                content: cleaned,
                toolUses: [],
                blocks: [],
                timestamp: entry.timestamp ? new Date(entry.timestamp).getTime() : Date.now(),
                textFiles: textFiles.length > 0 ? textFiles : undefined,
                ...(entry.isCompactSummary ? { isCompactSummary: true } : {}),
              });
            }
          }
        }
        continue;
      }

      if (Array.isArray(content)) {
        const toolResults = content.filter((b) => b.type === "tool_result");
        for (const tr of toolResults) {
          const toolId = tr.tool_use_id || "";
          const tool = toolUseMap.get(toolId);
          if (tool) {
            tool.output = extractOutput(tr);
            const images = extractToolImages(tr);
            if (images.length > 0) tool.images = images;
            tool.status = "done";
          }
        }

        const imageBlocks = content.filter(
          (b) => b.type === "image" && b.source?.type === "base64" && b.source.media_type && b.source.data,
        );
        const images: ImageAttachment[] = imageBlocks.map((b) => ({
          mediaType: b.source!.media_type as ImageAttachment["mediaType"],
          data: b.source!.data as string,
        }));

        const docBlocks = content.filter(
          (b) => b.type === "document" && b.source?.type === "base64" && b.source.media_type === "application/pdf" && b.source.data,
        );
        const documents: DocumentAttachment[] = docBlocks.map((b) => ({
          mediaType: "application/pdf" as const,
          data: b.source!.data as string,
          name: "document.pdf",
        }));

        const textParts = content.filter((b) => b.type === "text" && b.text).map((b) => b.text!);
        const userText = textParts.join("\n");

        if (images.length > 0 || documents.length > 0 || (userText && toolResults.length === 0)) {
          const stripped = userText ? stripCommandXml(userText) : "";
          const { cleaned, textFiles } = extractTextFiles(stripped);
          if (images.length > 0 || documents.length > 0 || cleaned || textFiles.length > 0) {
            const id = entry.message.id || entry.uuid || uuidv4();
            if (!seenUserIds.has(id)) {
              seenUserIds.add(id);
              messages.push({
                id,
                role: "user",
                content: cleaned,
                toolUses: [],
                blocks: [],
                timestamp: entry.timestamp ? new Date(entry.timestamp).getTime() : Date.now(),
                images: images.length > 0 ? images : undefined,
                documents: documents.length > 0 ? documents : undefined,
                textFiles: textFiles.length > 0 ? textFiles : undefined,
                ...(entry.isCompactSummary ? { isCompactSummary: true } : {}),
              });
            }
          }
        }
      }
    }

    if (entry.type === "assistant" && entry.message) {
      const content = entry.message.content;
      if (!Array.isArray(content)) continue;

      const toolUses: ToolUse[] = [];
      const blocks: ContentBlock[] = [];
      let textContent = "";

      const msgId = entry.message.id || uuidv4();
      const entryTs = entry.timestamp ? new Date(entry.timestamp).getTime() : 0;
      const hasThinking = content.some((b) => b.type === "thinking" && (b.thinking || b.signature));

      let thinkingDurationMs: number | undefined;
      if (hasThinking && lastUserOrToolResultTs && entryTs > lastUserOrToolResultTs) {
        thinkingDurationMs = entryTs - lastUserOrToolResultTs;
      }

      for (const block of content) {
        if (block.type === "thinking") {
          const redacted = !block.thinking && !!block.signature;
          if (!block.thinking && !redacted) continue;
          pushBlockCoalescingThinking(blocks, { type: "thinking", text: block.thinking ?? "", durationMs: thinkingDurationMs, redacted });
        } else if (block.type === "text" && block.text) {
          const cleaned = stripCliXml(block.text);
          if (cleaned) {
            textContent += cleaned;
            blocks.push({ type: "text", text: cleaned });
          }
        } else if (block.type === "tool_use") {
          const tool: ToolUse = {
            id: block.id || uuidv4(),
            name: block.name || "unknown",
            input: block.input ? JSON.stringify(block.input) : "",
            output: "",
            status: "running",
          };
          toolUses.push(tool);
          blocks.push({ type: "tool_use", toolUse: tool });
          toolUseMap.set(tool.id, tool);
        }
      }

      const trimmed = textContent.trim();
      if (toolUses.length === 0 && (trimmed === "No response requested." || /^API Error: \d+\s/.test(trimmed))) {
        continue;
      }

      const pictures = textContent ? findPictures(textContent, entry.cwd) : undefined;

      const existing = entry.message.id ? messageById.get(msgId) : undefined;
      if (existing) {
        if (textContent) existing.content += textContent;
        if (pictures) existing.pictures = { ...existing.pictures, ...pictures };
        for (const tu of toolUses) {
          if (!existing.toolUses.some((t) => t.id === tu.id)) {
            existing.toolUses.push(tu);
          }
        }
        for (const b of blocks) {
          if (b.type === "tool_use" && existing.blocks.some((eb) => eb.type === "tool_use" && eb.toolUse.id === b.toolUse.id)) {
            continue;
          }
          pushBlockCoalescingThinking(existing.blocks, b);
        }
      } else {
        const msg: ChatMessage = {
          id: msgId,
          role: "assistant",
          content: textContent,
          toolUses,
          blocks,
          timestamp: entry.timestamp ? new Date(entry.timestamp).getTime() : Date.now(),
          model: typeof entry.message.model === "string" ? entry.message.model : undefined,
          effort: effortOf(entry),
          ...(pictures ? { pictures } : {}),
        };
        messages.push(msg);
        messageById.set(msgId, msg);
      }
    }
  }

  return { messages, lastUsage, taskNotifications, agentsKilledAt };
}

const TAIL_LINES = 150;
const _PAGE_SIZE = 50;

export async function loadTranscript(sessionId: string, cwd: string, options?: { tailLines?: number }): Promise<TranscriptResult> {
  const fp = getTranscriptPath(sessionId, cwd);
  if (!existsSync(fp)) {
    return { messages: [], byteOffset: 0, totalSize: 0, lastUsage: null, taskNotifications: [], agentsKilledAt: undefined };
  }

  const t0 = performance.now();
  const tailCount = options?.tailLines;

  let lines: string[];
  let byteOffset: number;
  let totalSize: number;
  let readLabel: string;

  if (tailCount) {
    const result = await readTailLines(fp, tailCount);
    lines = result.lines;
    byteOffset = result.byteOffset;
    totalSize = result.totalSize;
    readLabel = `tail(${tailCount})`;
  } else {
    const raw = await readFile(fp, "utf-8");
    lines = raw.split(/\r?\n/).filter((l) => l.trim());
    byteOffset = 0;
    totalSize = raw.length;
    readLabel = "full";
  }
  const tRead = performance.now();

  const page = await parsePage(fp, lines, byteOffset, tailCount ?? TAIL_LINES);
  const { messages, lastUsage, taskNotifications, agentsKilledAt } = page;
  const tParse = performance.now();

  const sid = sessionId.slice(0, 8);
  debugLog(
    `[transcript:${sid}] ${readLabel}: ${page.lines.length} lines, ${messages.length} msgs | read=${(tRead - t0).toFixed(0)}ms parse=${(tParse - tRead).toFixed(0)}ms total=${(tParse - t0).toFixed(0)}ms`,
  );

  return { messages, byteOffset: page.byteOffset, totalSize, lastUsage, taskNotifications, agentsKilledAt };
}

/**
 * Load and parse a transcript at an absolute path (not the sessionId/cwd-derived
 * main path). Used for subagent transcripts under `<session>/subagents/`, which
 * share the exact JSONL shape the main parser handles. Returns [] if missing.
 */
export async function loadTranscriptFileAbs(absPath: string): Promise<ChatMessage[]> {
  if (!existsSync(absPath)) return [];
  const raw = await readFile(absPath, "utf-8");
  const lines = raw.split(/\r?\n/).filter((l) => l.trim());
  return parseLines(lines).messages;
}

const COMPACTION_PREFIX = "This session is being continued from a previous conversation";
const STRIP_ATTACHMENTS_RE = /^\[Attached [^\]]+\]\n*/gm;

/** Prompts returned to the client. Recall (up-arrow, history modal) needs
 *  depth, not the whole archive: a long-lived transcript holds hundreds of
 *  prompts and pasted prompts run to tens of KB each, so an uncapped list was
 *  megabytes of JSON pushed over the socket on every session connect. */
const PROMPT_HISTORY_LIMIT = 200;

/** Prompts longer than this are left out of recall entirely. Measured on a
 *  real long session: the median prompt is ~100 characters, but two pasted
 *  blobs (556KB and 469KB of log output) made up 1MB of a 1.33MB payload.
 *  Those are pastes, not prompts anyone re-runs from a history list, and
 *  truncating them instead would hand back a corrupted prompt on recall. */
const MAX_PROMPT_CHARS = 20_000;

interface PromptCacheEntry {
  /** Bytes consumed as whole lines — the exact resume point for the next read. */
  consumedBytes: number;
  /** Chronological, earlier duplicates already removed. */
  prompts: string[];
}

// Transcripts are append-only, so a re-read only needs the bytes added since
// last time. Without this, every connect re-parsed the entire file (83MB /
// 25k lines measured on a real long-running session ≈ 350ms warm, far worse
// cold), which is what made switching between sessions drag.
const promptCache = new Map<string, PromptCacheEntry>();

/** How much cross-session history a suggestion list carries, and how long it
 *  may be served before another scan. */
const GLOBAL_PROMPT_LIMIT = 400;
const GLOBAL_PROMPT_TTL_MS = 60_000;
let globalPrompts: { prompts: string[]; builtAt: number } | null = null;
let globalPromptsBuilding: Promise<string[]> | null = null;

/** Extract the user-visible prompt from one transcript line, or null when the
 *  line is not a recallable prompt (tool results, slash commands, compaction
 *  headers, system reminders). */
function promptFromLine(line: string): string | null {
  let entry: { type?: string; message?: { content?: unknown }; attachment?: QueuedCommandAttachment };
  try {
    entry = JSON.parse(line);
  } catch {
    return null;
  }
  const queued = entry.type === "attachment" ? humanQueuedPrompt(entry.attachment) : null;
  if (queued === null && (entry.type !== "user" || !entry.message)) return null;
  const content = queued ?? entry.message?.content;

  let text = "";
  if (typeof content === "string") {
    text = stripCommandXml(content);
  } else if (Array.isArray(content)) {
    if (content.some((b) => b.type === "tool_result")) return null;
    text = content
      .filter((b) => b.type === "text" && b.text)
      .map((b) => b.text)
      .join("\n");
    if (text) text = stripCommandXml(text);
  }

  text = text.replace(STRIP_ATTACHMENTS_RE, "").trim();
  if (!text || text.startsWith("/")) return null;
  if (text.length > MAX_PROMPT_CHARS) return null;
  if (text.startsWith(COMPACTION_PREFIX)) return null;
  if (text.startsWith("<") && text.includes("system-reminder")) return null;
  return text;
}

export async function loadPromptHistory(sessionId: string, cwd: string, limit = PROMPT_HISTORY_LIMIT): Promise<string[]> {
  const fp = getTranscriptPath(sessionId, cwd);
  let size: number;
  try {
    size = (await stat(fp)).size;
  } catch {
    return [];
  }

  const cached = promptCache.get(fp);
  // A file smaller than what we consumed was rotated or rewritten: start over.
  const resumeFrom = cached && cached.consumedBytes <= size ? cached.consumedBytes : 0;
  if (cached && resumeFrom === size) return cached.prompts.slice(-limit).reverse();

  const prompts = resumeFrom > 0 ? cached!.prompts : [];
  let consumed = resumeFrom;

  const rl = createInterface({
    input: createReadStream(fp, { encoding: "utf-8", start: resumeFrom }),
    crlfDelay: Infinity,
  });
  let lastLineCost = 0;
  for await (const line of rl) {
    // Byte accounting drives the next resume point, so it counts every line —
    // including unparseable ones — plus its newline.
    lastLineCost = Buffer.byteLength(line) + 1;
    consumed += lastLineCost;
    const text = promptFromLine(line);
    if (!text) continue;
    const dupe = prompts.indexOf(text);
    if (dupe !== -1) prompts.splice(dupe, 1);
    prompts.push(text);
  }
  // Overshooting the file size means the last line carried no newline: the
  // writer was mid-append. It is not consumed, so the next read picks it up
  // whole rather than resuming inside it and losing that prompt for good.
  if (consumed > size) consumed -= lastLineCost;
  consumed = Math.min(consumed, size);

  // Keep the cache bounded — anything past twice the served depth can never
  // reach a caller, and dropping it only means a re-appearing old prompt
  // counts as new, which is what recall order should say anyway.
  if (prompts.length > limit * 2) prompts.splice(0, prompts.length - limit * 2);
  promptCache.set(fp, { consumedBytes: consumed, prompts });

  return prompts.slice(-limit).reverse();
}

/** Every session's prompts, newest session first, for suggestions in a session
 *  that has little or no history of its own. Rebuilt at most once a minute and
 *  whenever a prompt is sent; each transcript is read incrementally, so a
 *  rebuild only reads what was appended since the last one. */
export async function loadGlobalPromptHistory(): Promise<string[]> {
  if (globalPrompts && Date.now() - globalPrompts.builtAt < GLOBAL_PROMPT_TTL_MS) return globalPrompts.prompts;
  if (globalPromptsBuilding) return globalPromptsBuilding;
  globalPromptsBuilding = (async () => {
    try {
      const groups = await scanAllSessions();
      const ignored = getDefaults().ignoredSessionFolders;
      const sessions = groups
        .flatMap((group) => group.sessions)
        .filter((s) => !isCwdIgnored(s.cwd, ignored))
        .sort((a, b) => b.lastActiveAt - a.lastActiveAt);
      const segments = await Promise.all(sessions.map((s) => loadPromptHistory(s.id, s.cwd)));
      const prompts = mergePromptHistory(segments).slice(0, GLOBAL_PROMPT_LIMIT);
      globalPrompts = { prompts, builtAt: Date.now() };
      return prompts;
    } catch {
      return globalPrompts?.prompts ?? [];
    }
  })();
  try {
    return await globalPromptsBuilding;
  } finally {
    globalPromptsBuilding = null;
  }
}

/** A prompt was just sent: the next reader rebuilds rather than serving the
 *  list built before it. */
export function invalidateGlobalPromptHistory(): void {
  globalPrompts = null;
}

export async function loadLastAssistantMessage(cliSessionId: string, cwd: string): Promise<ChatMessage | null> {
  const { messages } = await loadTranscript(cliSessionId, cwd, { tailLines: 100 });
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant") return messages[i];
  }
  return null;
}

export async function loadMoreMessages(
  sessionId: string,
  cwd: string,
  byteOffset: number,
  targetLines?: number,
): Promise<{ messages: ChatMessage[]; newByteOffset: number }> {
  if (byteOffset <= 0) return { messages: [], newByteOffset: 0 };

  const fp = getTranscriptPath(sessionId, cwd);
  const t0 = performance.now();
  const pageLines = targetLines || TAIL_LINES;
  const { lines, newByteOffset } = await readMoreLines(fp, byteOffset, pageLines);
  const tRead = performance.now();

  const page = await parsePage(fp, lines, newByteOffset, pageLines);
  const tParse = performance.now();

  const sid = sessionId.slice(0, 8);
  debugLog(
    `[transcript:${sid}] more: ${page.lines.length} lines, ${page.messages.length} msgs | read=${(tRead - t0).toFixed(0)}ms parse=${(tParse - tRead).toFixed(0)}ms`,
  );

  return { messages: page.messages, newByteOffset: page.byteOffset };
}

function extractOutput(block: TranscriptBlock): string {
  if (typeof block.content === "string") return block.content;
  if (Array.isArray(block.content)) {
    return block.content
      .map((b) => {
        if (typeof b === "string") return b;
        if (b.type === "text" && b.text) return b.text;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/** The images a tool returned. A Read of a screenshot answers with a picture
 *  rather than text, which extractOutput cannot carry, so the card shows them. */
function extractToolImages(block: TranscriptBlock): ImageAttachment[] {
  if (!Array.isArray(block.content)) return [];
  const images: ImageAttachment[] = [];
  for (const b of block.content) {
    if (typeof b === "string" || b.type !== "image") continue;
    const mediaType = b.source?.media_type;
    const data = b.source?.data;
    if (!mediaType || !data) continue;
    images.push({ mediaType: mediaType as ImageAttachment["mediaType"], data });
  }
  return images;
}

interface SessionMeta {
  id: string;
  cwd: string;
  title: string;
  createdAt: number;
  lastActiveAt: number;
}

/** Claude Code writes its own conversation title as an `ai-title` record, and
 *  appends it again on later turns; the value is stable. The newest record is
 *  near the end (the largest gap measured on real sessions was about 38 KB),
 *  so a bounded tail read finds it without reading a 90 MB transcript. */
const AI_TITLE_TAIL_BYTES = 128 * 1024;

export async function readAiTitleFromTail(filePath: string): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, "r");
    const { size } = await handle.stat();
    if (size === 0) return null;
    const length = Math.min(size, AI_TITLE_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    const lines = buffer.toString("utf-8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      // Cheap reject before parsing: most lines are large api-request records.
      if (!line.includes('"ai-title"')) continue;
      try {
        const entry = JSON.parse(line) as { type?: unknown; aiTitle?: unknown };
        if (entry.type === "ai-title" && typeof entry.aiTitle === "string") {
          const title = entry.aiTitle.trim();
          if (title) return title;
        }
      } catch {
        // The first line is partial when the tail did not start at byte 0.
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    // A mocked or partially built handle may have no close, and a throw from
    // finally would escape this function's own catch.
    if (typeof handle?.close === "function") {
      try {
        await handle.close();
      } catch {}
    }
  }
}

/** The stored title for a session, resolving its transcript the same way the
 *  rest of this module does (a session moved into a worktree lives elsewhere). */
export async function readSessionAiTitle(sessionId: string, cwd: string): Promise<string | null> {
  return readAiTitleFromTail(getTranscriptPath(sessionId, cwd));
}

async function extractSessionMeta(filePath: string): Promise<SessionMeta | null> {
  const id = path.basename(filePath, ".jsonl");
  let cwd = "";
  let title = "";
  let createdAt = 0;
  let stream: ReturnType<typeof createReadStream> | null = null;

  try {
    const fileStat = await stat(filePath);
    const lastActiveAt = fileStat.mtimeMs;

    stream = createReadStream(filePath, { encoding: "utf-8" });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });

    let linesRead = 0;
    for await (const line of rl) {
      if (linesRead > 50) break;
      linesRead++;

      let entry: TranscriptEntry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }

      if (entry.type === "user" && entry.cwd && !cwd) {
        cwd = entry.cwd;
      }

      if (entry.timestamp && !createdAt) {
        createdAt = new Date(entry.timestamp).getTime();
      }

      if (entry.type === "user" && entry.message && !title && !entry.isCompactSummary) {
        const content = entry.message.content;
        let candidate = "";
        if (typeof content === "string") {
          candidate = content;
        } else if (Array.isArray(content)) {
          const textBlock = content.find((b) => b.type === "text" && b.text);
          if (textBlock?.text) candidate = textBlock.text;
        }
        candidate = unwrapPastedContent(candidate);
        // Skip system-generated messages like [Request interrupted...] and XML tags
        if (candidate && !candidate.startsWith("[") && !candidate.startsWith("<")) {
          title = candidate.slice(0, 120);
        }
      }

      if (cwd && title && createdAt) break;
    }

    rl.close();

    if (!cwd) return null;

    // The first prompt is only the fallback: Claude Code's own title is the
    // one its /resume list shows, and it lives at the end of the file.
    const aiTitle = await readAiTitleFromTail(filePath);

    return {
      id,
      cwd,
      title: aiTitle ?? (title || "Untitled session"),
      createdAt: createdAt || lastActiveAt,
      lastActiveAt,
    };
  } catch {
    return null;
  } finally {
    stream?.destroy();
  }
}

export async function findSessionCwd(sessionId: string): Promise<string | null> {
  const projectsDir = path.join(getClaudeDir(), "projects");
  if (!existsSync(projectsDir)) return null;

  let projectDirs: string[];
  try {
    projectDirs = await readdir(projectsDir);
  } catch {
    return null;
  }

  const filename = `${sessionId}.jsonl`;
  for (const dir of projectDirs) {
    const filePath = path.join(projectsDir, dir, filename);
    if (existsSync(filePath)) {
      const meta = await extractSessionMeta(filePath);
      if (meta?.cwd) return meta.cwd;
      return null;
    }
  }
  return null;
}

/**
 * The working directory the newest transcript entries name. Claude Code writes
 * `cwd` on its conversation entries, and a session relocated into a worktree
 * appends a `relocatedCwd` record, so the tail says where the CLI last was.
 * Only the tail is read, so a long history costs one small read. Used to give
 * sessions created before the worktree was stored the directory they are in.
 */
export async function readTranscriptCwd(sessionId: string, cwd: string): Promise<string | null> {
  const filePath = getTranscriptPath(sessionId, cwd);
  if (!existsSync(filePath)) return null;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, "r");
    const { size } = await handle.stat();
    if (size === 0) return null;
    const length = Math.min(size, 256 * 1024);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    const lines = buffer.toString("utf-8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line.startsWith("{")) continue;
      let entry: { cwd?: unknown; relocatedCwd?: unknown };
      try {
        entry = JSON.parse(line);
      } catch {
        // The first line is partial when the tail did not start at byte 0.
        continue;
      }
      if (typeof entry.cwd === "string" && entry.cwd) return entry.cwd;
      if (typeof entry.relocatedCwd === "string" && entry.relocatedCwd) return entry.relocatedCwd;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

export async function scanAllSessions(): Promise<SessionGroup[]> {
  const projectsDir = path.join(getClaudeDir(), "projects");
  if (!existsSync(projectsDir)) return [];

  let projectDirs: string[];
  try {
    projectDirs = await readdir(projectsDir);
  } catch {
    return [];
  }

  const allMeta: SessionMeta[] = [];

  for (const dir of projectDirs) {
    const dirPath = path.join(projectsDir, dir);
    let files: string[];
    try {
      files = await readdir(dirPath);
    } catch {
      continue;
    }

    const jsonlFiles = files.filter((f) => f.endsWith(".jsonl"));
    const metas = await Promise.all(jsonlFiles.map((f) => extractSessionMeta(path.join(dirPath, f))));

    for (const meta of metas) {
      if (meta) allMeta.push(meta);
    }
  }

  const groups = new Map<string, SessionInfo[]>();

  for (const meta of allMeta) {
    const sessions = groups.get(meta.cwd) || [];
    sessions.push({
      id: meta.id,
      name: meta.title,
      cwd: meta.cwd,
      createdAt: meta.createdAt,
      lastActiveAt: meta.lastActiveAt,
      status: "idle",
    });
    groups.set(meta.cwd, sessions);
  }

  const result: SessionGroup[] = [];
  for (const [cwd, sessions] of groups) {
    sessions.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
    result.push({
      cwd,
      dirName: path.basename(cwd) || cwd,
      sessions,
      totalSessionCount: sessions.length,
    });
  }

  result.sort((a, b) => {
    const aLatest = a.sessions[0]?.lastActiveAt || 0;
    const bLatest = b.sessions[0]?.lastActiveAt || 0;
    return bLatest - aLatest;
  });

  return result;
}

function metaToSessionInfo(meta: SessionMeta): SessionInfo {
  const prefs = getSessionPrefs(meta.id);
  // Sessions are born with their folder name in prefs, so only a different
  // name is one the user chose; the rest keep the title the scan found.
  const folder = path.basename(meta.cwd) || meta.cwd;
  const userTitle = prefs?.name?.trim();
  return {
    id: meta.id,
    name: userTitle && userTitle !== folder ? userTitle : meta.title,
    cwd: meta.cwd,
    createdAt: meta.createdAt,
    lastActiveAt: meta.lastActiveAt,
    status: "idle",
    model: prefs?.model,
    runtime: prefs?.runtime,
    pendingRequestCount: 0,
  };
}

export async function scanSessionsForCwd(targetCwd: string): Promise<SessionInfo[]> {
  const projectsDir = path.join(getClaudeDir(), "projects");
  if (!existsSync(projectsDir)) return [];

  let projectDirs: string[];
  try {
    projectDirs = await readdir(projectsDir);
  } catch {
    return [];
  }

  const results: SessionInfo[] = [];

  for (const dir of projectDirs) {
    const dirPath = path.join(projectsDir, dir);
    let files: string[];
    try {
      files = await readdir(dirPath);
    } catch {
      continue;
    }

    const jsonlFiles = files.filter((f) => f.endsWith(".jsonl"));
    const metas = await Promise.all(jsonlFiles.map((f) => extractSessionMeta(path.join(dirPath, f))));

    for (const meta of metas) {
      if (meta && meta.cwd === targetCwd) {
        results.push(metaToSessionInfo(meta));
      }
    }
  }

  results.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  return results;
}

export async function scanSessionsByIds(ids: string[]): Promise<SessionInfo[]> {
  if (ids.length === 0) return [];
  const projectsDir = path.join(getClaudeDir(), "projects");
  if (!existsSync(projectsDir)) return [];

  let projectDirs: string[];
  try {
    projectDirs = await readdir(projectsDir);
  } catch {
    return [];
  }

  const idSet = new Set(ids);
  const results: SessionInfo[] = [];

  for (const dir of projectDirs) {
    if (idSet.size === 0) break;
    const dirPath = path.join(projectsDir, dir);
    let files: string[];
    try {
      files = await readdir(dirPath);
    } catch {
      continue;
    }

    const matching = files.filter((f) => f.endsWith(".jsonl") && idSet.has(f.slice(0, -".jsonl".length)));
    if (matching.length === 0) continue;

    const metas = await Promise.all(matching.map((f) => extractSessionMeta(path.join(dirPath, f))));
    for (const meta of metas) {
      if (meta) {
        results.push(metaToSessionInfo(meta));
        idSet.delete(meta.id);
      }
    }
  }

  return results;
}

interface TranscriptFileInfo {
  filePath: string;
  sessionId: string;
  mtimeMs: number;
}

export async function listAllTranscriptFiles(): Promise<TranscriptFileInfo[]> {
  const projectsDir = path.join(getClaudeDir(), "projects");
  if (!existsSync(projectsDir)) return [];

  let projectDirs: string[];
  try {
    projectDirs = await readdir(projectsDir);
  } catch {
    return [];
  }

  const results: TranscriptFileInfo[] = [];

  for (const dir of projectDirs) {
    if (dir.includes(".cockpit")) continue;
    const dirPath = path.join(projectsDir, dir);
    let files: string[];
    try {
      files = await readdir(dirPath);
    } catch {
      continue;
    }

    for (const f of files) {
      if (!f.endsWith(".jsonl")) continue;
      const filePath = path.join(dirPath, f);
      try {
        const s = await stat(filePath);
        results.push({ filePath, sessionId: f.slice(0, -6), mtimeMs: s.mtimeMs });
      } catch {}
    }
  }

  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

export async function findTranscriptFile(sessionId: string): Promise<string | null> {
  const projectsDir = path.join(getClaudeDir(), "projects");
  if (!existsSync(projectsDir)) return null;

  let projectDirs: string[];
  try {
    projectDirs = await readdir(projectsDir);
  } catch {
    return null;
  }

  const filename = `${sessionId}.jsonl`;
  for (const dir of projectDirs) {
    const filePath = path.join(projectsDir, dir, filename);
    if (existsSync(filePath)) return filePath;
  }
  return null;
}

export interface ThinkingCheckResult {
  hasNonAnthropicThinking: boolean;
  count: number;
  models: string[];
}

export async function checkNonAnthropicThinking(filePath: string): Promise<ThinkingCheckResult> {
  const raw = await readFile(filePath, "utf-8");
  let count = 0;
  const models = new Set<string>();

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let entry: TranscriptEntry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type !== "assistant" || !entry.message) continue;
    const model = entry.message.model || "";
    if (model.startsWith("claude")) continue;

    const content = entry.message.content;
    if (!Array.isArray(content)) continue;
    const hasThinking = content.some((b) => typeof b === "object" && b !== null && (b as TranscriptBlock).type === "thinking");
    if (hasThinking) {
      count++;
      if (model) models.add(model);
    }
  }

  return { hasNonAnthropicThinking: count > 0, count, models: [...models] };
}

export async function stripNonAnthropicThinking(filePath: string): Promise<number> {
  const raw = await readFile(filePath, "utf-8");
  const lines = raw.split("\n");
  const output: string[] = [];
  let stripped = 0;

  for (const line of lines) {
    if (!line.trim()) {
      output.push(line);
      continue;
    }
    let entry: TranscriptEntry;
    try {
      entry = JSON.parse(line);
    } catch {
      output.push(line);
      continue;
    }
    if (entry.type !== "assistant" || !entry.message) {
      output.push(line);
      continue;
    }
    const model = entry.message.model || "";
    if (model.startsWith("claude")) {
      output.push(line);
      continue;
    }
    const content = entry.message.content;
    if (!Array.isArray(content)) {
      output.push(line);
      continue;
    }
    const filtered = content.filter((b) => !(typeof b === "object" && b !== null && (b as TranscriptBlock).type === "thinking"));
    if (filtered.length !== content.length) {
      stripped++;
      entry.message.content = filtered as TranscriptBlock[];
      output.push(JSON.stringify(entry));
    } else {
      output.push(line);
    }
  }

  await writeFile(filePath, output.join("\n"));
  return stripped;
}

export async function globalSearch(
  query: string,
  limit: number,
  offset = 0,
  ignoredFolders: readonly string[] = [],
): Promise<{ results: GlobalSearchResult[]; totalFilesSearched: number; truncated: boolean }> {
  const MAX_FILES = 500;
  const MAX_PARSED_BASE = 30;
  const MAX_PER_FILE = 10;
  const effectiveLimit = Math.min(limit, 100);
  const lowerQuery = query.toLowerCase();

  // When paginating, allow parsing more files to reach the offset
  const maxParsed = MAX_PARSED_BASE + Math.ceil(offset / MAX_PER_FILE);

  const files = await listAllTranscriptFiles();
  const searchFiles = files.slice(0, MAX_FILES);

  const results: GlobalSearchResult[] = [];
  let totalFound = 0;
  let filesParsed = 0;
  let truncated = false;

  for (const file of searchFiles) {
    if (results.length >= effectiveLimit || filesParsed >= maxParsed) {
      truncated = true;
      break;
    }

    let raw: string;
    try {
      raw = await readFile(file.filePath, "utf-8");
    } catch {
      continue;
    }

    if (!raw.toLowerCase().includes(lowerQuery)) continue;

    filesParsed++;
    const lines = raw.split(/\r?\n/).filter((l) => l.trim());
    const { messages } = parseLines(lines);

    let cwd = "";
    let sessionTitle = "";
    for (let j = 0; j < Math.min(lines.length, 50); j++) {
      try {
        const entry: TranscriptEntry = JSON.parse(lines[j]);
        if (entry.type === "user" && entry.cwd && !cwd) cwd = entry.cwd;
        if (entry.type === "user" && entry.message && !sessionTitle && !entry.isCompactSummary) {
          const content = entry.message.content;
          let candidate = "";
          if (typeof content === "string") candidate = content;
          else if (Array.isArray(content)) {
            const tb = content.find((b: TranscriptBlock) => b.type === "text" && b.text);
            if (tb?.text) candidate = tb.text;
          }
          candidate = unwrapPastedContent(candidate);
          if (candidate && !candidate.startsWith("[") && !candidate.startsWith("<")) {
            sessionTitle = candidate.slice(0, 120);
          }
        }
        if (cwd && sessionTitle) break;
      } catch {}
    }

    if (!cwd) continue;
    if (isCwdIgnored(cwd, ignoredFolders)) continue;
    if (cwd.endsWith(".cockpit/reviews") || cwd.endsWith(".cockpit/jobs")) continue;

    const dirName = path.basename(cwd) || cwd;
    let fileResults = 0;

    for (let i = 0; i < messages.length; i++) {
      if (fileResults >= MAX_PER_FILE || results.length >= effectiveLimit) break;

      const msg = messages[i];
      if (msg.role !== "user" && msg.role !== "assistant") continue;

      if (i > 0 && messages[i - 1].content === "__compacted__") continue;
      if (i > 1 && messages[i - 2].content === "__compacted__") continue;

      let text = "";
      if (msg.blocks && msg.blocks.length > 0) {
        text = msg.blocks
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("\n");
      }
      if (!text && typeof msg.content === "string") {
        text = msg.content;
      }
      if (!text) continue;

      const matchIndex = text.toLowerCase().indexOf(lowerQuery);
      if (matchIndex === -1) continue;

      totalFound++;
      fileResults++;

      if (totalFound <= offset) continue;

      const previewStart = Math.max(0, matchIndex - 100);
      const previewEnd = Math.min(text.length, matchIndex + query.length + 100);
      let preview = text.slice(previewStart, previewEnd);
      let matchStart = matchIndex - previewStart;

      if (previewStart > 0) {
        preview = "..." + preview;
        matchStart += 3;
      }
      if (previewEnd < text.length) {
        preview = preview + "...";
      }

      results.push({
        sessionId: file.sessionId,
        sessionName: sessionTitle || "Untitled session",
        cwd,
        dirName,
        messageId: msg.id,
        role: msg.role as "user" | "assistant",
        timestamp: msg.timestamp,
        preview,
        matchStart,
        matchLength: query.length,
        fullContent: text.length > 2000 ? text.slice(0, 2000) + "..." : text,
      });
    }
  }

  results.sort((a, b) => b.timestamp - a.timestamp);
  return { results, totalFilesSearched: searchFiles.length, truncated };
}
