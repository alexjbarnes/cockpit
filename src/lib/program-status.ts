/**
 * Program Status Protocol (OSC 7501) wire grammar, scanner and record set.
 *
 * Claude Code asks its terminal whether it supports program status with
 * `ESC ] 7501 ; ? BEL` once, about 300ms after spawn. A terminal that understands
 * it answers with a list of the states and kinds it accepts, and from then on
 * the program reports its own state as OSC 7501 records:
 *
 *   ESC ] 7501 ; state=idle:app=claude-code BEL
 *   ESC ] 7501 ; state=blocked:kind=permission:msg=<base64> ST
 *   ESC ] 7501 ; id=<child id>:state=working:title=<base64> BEL
 *   ESC ] 7501 ; state=clear BEL
 *
 * The bodies are `key=value` pairs split on `:`. `msg` and `title` are base64
 * UTF-8. A record with no `id` is the root; one with an id is a child beneath
 * it. A `clear` state removes the record (and, for a root or a parent, its
 * descendants).
 *
 * Cockpit only ever answers the 7501 query. DA1, XTVERSION and DECRQM are
 * deliberately not answered: a DA1 reply closes the CLI's reply batch and any
 * 7501 reply written after it is ignored (see the OSC spike on CK-103).
 *
 * This module is pure and client-safe: it has no Node imports.
 */

export const PROGRAM_STATUS_OSC_PREFIX = "\x1b]7501;";

export const PROGRAM_STATUS_STATES = ["idle", "working", "done", "blocked", "error"] as const;
export type ProgramStatusLiveState = (typeof PROGRAM_STATUS_STATES)[number];
export type ProgramStatusState = ProgramStatusLiveState | "clear";

export const PROGRAM_STATUS_KINDS = ["permission", "question", "auth"] as const;
export type ProgramStatusKind = (typeof PROGRAM_STATUS_KINDS)[number];

/** The only bytes a supporting terminal writes back when it sees the query. */
export const PROGRAM_STATUS_QUERY_REPLY = `${PROGRAM_STATUS_OSC_PREFIX}?:states=${PROGRAM_STATUS_STATES.join(",")}:kinds=${PROGRAM_STATUS_KINDS.join(",")}\x1b\\`;

/** The spec caps the whole sequence at 4096 bytes; `ESC ] 7501 ;` and `ESC \` take 9. */
export const PROGRAM_STATUS_MAX_BODY_BYTES = 4087;

const MAX_KEY_BYTES = 16;
const MAX_MSG_ENCODED = 2732;
const MAX_MSG_DECODED = 2048;
const MAX_TITLE_ENCODED = 256;
const MAX_TITLE_DECODED = 192;
const MAX_ID_LENGTH = 128;
const MAX_ID_DEPTH = 8;
const MAX_APP_BYTES = 32;
/** Spec ceiling; LRU-evicted past it, never evicting the root. */
export const PROGRAM_STATUS_MAX_RECORDS = 256;

export interface ProgramStatusReport {
  /** Null addresses the root record. */
  id: string | null;
  state: ProgramStatusState;
  kind?: ProgramStatusKind;
  progress?: number;
  app?: string;
  title?: string;
  msg?: string;
}

/** A stored report, which is never a `clear`: that is acted on instead. */
export interface ProgramStatusRecord extends Omit<ProgramStatusReport, "state"> {
  state: ProgramStatusLiveState;
}

export interface ProgramStatusSnapshot {
  root: ProgramStatusRecord | null;
  children: ProgramStatusRecord[];
}

export type ProgramStatusParseResult = { type: "query" } | { type: "report"; report: ProgramStatusReport };

const KEY_RE = /^[a-z]+$/;
const VALUE_RE = /^[A-Za-z0-9_.,+/=-]*$/;
const SEGMENT_RE = /^[A-Za-z0-9_.+-]{1,32}$/;
const APP_RE = /^[A-Za-z0-9_.+-]+$/;
const PROGRESS_RE = /^0*(\d{1,3})$/;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: decoded C0/DEL/C1 controls are refused by the spec
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const utf8Encoder = new TextEncoder();

function utf8Length(value: string): number {
  return utf8Encoder.encode(value).length;
}

function isValidId(id: string): boolean {
  if (id.length > MAX_ID_LENGTH) return false;
  const segments = id.split("/");
  return segments.length <= MAX_ID_DEPTH && segments.every((segment) => SEGMENT_RE.test(segment));
}

/** Decoded single-line text, or null when the whole report must be discarded. */
function decodeText(encoded: string, maxDecoded: number): string | null {
  if (!BASE64_RE.test(encoded)) return null;
  const unpadded = encoded.replace(/=+$/, "");
  if (unpadded.length % 4 === 1) return null;
  let binary: string;
  try {
    binary = atob(unpadded + "=".repeat((4 - (unpadded.length % 4)) % 4));
  } catch {
    return null;
  }
  if (binary.length > maxDecoded) return null;
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  let text: string;
  try {
    text = utf8Decoder.decode(bytes);
  } catch {
    return null;
  }
  return CONTROL_RE.test(text) ? null : text;
}

/**
 * Parse the body between `OSC 7501;` and its terminator. Null means ignore the
 * message whole: no state, a malformed id, an over-cap body, bad base64 or
 * decoded control characters.
 */
export function parseProgramStatusBody(body: string): ProgramStatusParseResult | null {
  // Bounded on its own even though the scanner also caps, because this is exported.
  if (utf8Length(body) > PROGRAM_STATUS_MAX_BODY_BYTES) return null;
  if (body.trim() === "?") return { type: "query" };

  const pairs = new Map<string, string>();
  const texts: Partial<Record<"msg" | "title", string>> = {};
  for (const pair of body.split(":")) {
    const equals = pair.indexOf("=");
    if (equals === -1) continue;
    const key = pair.slice(0, equals).trim();
    const value = pair.slice(equals + 1).trim();
    // Every occurrence is checked, so a later duplicate cannot launder a broken one.
    if (
      utf8Length(key) > MAX_KEY_BYTES ||
      (key === "app" && utf8Length(value) > MAX_APP_BYTES) ||
      (key === "msg" && utf8Length(value) > MAX_MSG_ENCODED) ||
      (key === "title" && utf8Length(value) > MAX_TITLE_ENCODED) ||
      (key === "id" && !isValidId(value))
    ) {
      return null;
    }
    // Malformed pairs are skipped; the rest of the report still applies.
    if (!KEY_RE.test(key) || !VALUE_RE.test(value)) continue;
    if (key === "msg" || key === "title") {
      const text = decodeText(value, key === "msg" ? MAX_MSG_DECODED : MAX_TITLE_DECODED);
      if (text === null) return null;
      texts[key] = text;
      continue;
    }
    pairs.set(key, value);
  }

  const rawState = pairs.get("state");
  if (rawState !== undefined && rawState !== "clear" && !(PROGRAM_STATUS_STATES as readonly string[]).includes(rawState)) {
    return null;
  }
  if (rawState === undefined) return null;
  const state = rawState as ProgramStatusState;
  const report: ProgramStatusReport = { id: pairs.get("id") ?? null, state };

  const kind = pairs.get("kind");
  if (state === "blocked" && kind !== undefined && (PROGRAM_STATUS_KINDS as readonly string[]).includes(kind)) {
    report.kind = kind as ProgramStatusKind;
  }
  const progressDigits = PROGRESS_RE.exec(pairs.get("progress") ?? "")?.[1];
  if ((state === "working" || state === "blocked") && progressDigits !== undefined) {
    const value = Number.parseInt(progressDigits, 10);
    if (value <= 100) report.progress = value;
  }
  const app = pairs.get("app");
  if (app !== undefined && APP_RE.test(app)) report.app = app;
  if (texts.msg) report.msg = texts.msg;
  if (texts.title) report.title = texts.title;
  return { type: "report", report };
}

export type ProgramStatusEvent = { type: "report"; report: ProgramStatusReport; offset: number } | { type: "query"; offset: number };

type OscFrameEnd = { index: number; length: number; aborted?: true };

/** BEL, ST, or (as xterm does) an unconsumed non-ST ESC ends an OSC frame. */
function findOscTerminator(data: string, from: number, limit: number): OscFrameEnd | null {
  const end = Math.min(limit, data.length);
  for (let index = from; index < end; index++) {
    const code = data.charCodeAt(index);
    if (code === 0x07) return { index, length: 1 };
    if (code === 0x18 || code === 0x1a) return { index, length: 1, aborted: true };
    if (code === 0x1b && index + 1 < data.length) {
      return { index, length: data.charCodeAt(index + 1) === 0x5c ? 2 : 0 };
    }
  }
  return null;
}

/**
 * Stateful OSC 7501 scanner for one PTY stream. Events come back in byte order
 * as `report` or `query`; there is deliberately no DA1/XTVERSION event because
 * nothing answers them. Partial frames are carried across chunks. A frame over
 * the body cap is dropped whole.
 */
export function createProgramStatusScanner(): (chunk: string) => ProgramStatusEvent[] {
  let pending = "";

  return (chunk) => {
    if (pending.length === 0 && !chunk.includes("\x1b")) return [];
    const carried = pending.length;
    const combined = pending + chunk;
    pending = "";
    const offsetOf = (end: number): number => Math.max(0, end - carried);
    const events: ProgramStatusEvent[] = [];
    let cursor = 0;
    while (cursor < combined.length) {
      const esc = combined.indexOf("\x1b", cursor);
      if (esc === -1) break;
      if (!combined.startsWith(PROGRAM_STATUS_OSC_PREFIX, esc)) {
        // A marker split across chunks: hold the introducer's suffix, not the junk before it.
        const rest = combined.slice(esc);
        if (rest.length < PROGRAM_STATUS_OSC_PREFIX.length && PROGRAM_STATUS_OSC_PREFIX.startsWith(rest)) {
          pending = rest;
          break;
        }
        cursor = esc + 1;
        continue;
      }
      const bodyStart = esc + PROGRAM_STATUS_OSC_PREFIX.length;
      const terminator = findOscTerminator(combined, bodyStart, combined.length);
      if (terminator === null) {
        // A trailing ESC may open the ST of a body already at the cap.
        const retainable = PROGRAM_STATUS_MAX_BODY_BYTES + (combined.endsWith("\x1b") ? 1 : 0);
        if (combined.length - bodyStart <= retainable) {
          pending = combined.slice(esc);
          break;
        }
        // Over the sequence cap: discard whole and resume after the introducer.
        cursor = bodyStart;
        continue;
      }
      cursor = terminator.index + terminator.length;
      const parsed = terminator.aborted ? null : parseProgramStatusBody(combined.slice(bodyStart, terminator.index));
      if (parsed?.type === "query") {
        events.push({ type: "query", offset: offsetOf(cursor) });
      } else if (parsed?.type === "report") {
        events.push({ type: "report", report: parsed.report, offset: offsetOf(cursor) });
      }
    }
    return events;
  };
}

export interface ProgramStatusStripResult {
  text: string;
  carry: string;
  /** The chunk ended inside an over-cap frame that is being discarded. Pass it
   *  back on the next chunk so the frame's tail cannot reach the screen. */
  discarding: boolean;
}

/**
 * Remove complete OSC 7501 query and report frames from a chunk destined for
 * the screen buffer or `onPtyData`. An unterminated frame is returned as
 * `carry` so the caller can hold it out of the buffer until the next chunk
 * completes it; a split frame must never leave `state=blocked:msg=...` where
 * the dialog detector can read it. Other OSC and CSI sequences are untouched.
 */
export function stripProgramStatusFrames(input: string, discarding = false): ProgramStatusStripResult {
  let text = "";
  let cursor = 0;
  if (discarding) {
    // Mid-way through a frame already discarded for exceeding the cap: drop
    // everything up to its terminator, wherever it lands.
    const end = findOscTerminator(input, 0, input.length);
    if (end === null) {
      // A trailing ESC may be half of ST; hold it so the next chunk can tell.
      return { text: "", carry: input.endsWith("\x1b") ? "\x1b" : "", discarding: true };
    }
    cursor = end.index + (end.length === 0 ? 1 : end.length);
    discarding = false;
  }
  while (cursor < input.length) {
    const esc = input.indexOf("\x1b", cursor);
    if (esc === -1) {
      text += input.slice(cursor);
      break;
    }
    if (!input.startsWith(PROGRAM_STATUS_OSC_PREFIX, esc)) {
      const rest = input.slice(esc);
      if (rest.length < PROGRAM_STATUS_OSC_PREFIX.length && PROGRAM_STATUS_OSC_PREFIX.startsWith(rest)) {
        text += input.slice(cursor, esc);
        return { text, carry: rest, discarding: false };
      }
      text += input.slice(cursor, esc + 1);
      cursor = esc + 1;
      continue;
    }
    const bodyStart = esc + PROGRAM_STATUS_OSC_PREFIX.length;
    const terminator = findOscTerminator(input, bodyStart, input.length);
    if (terminator === null) {
      const retainable = PROGRAM_STATUS_MAX_BODY_BYTES + (input.endsWith("\x1b") ? 1 : 0);
      if (input.length - bodyStart <= retainable) {
        text += input.slice(cursor, esc);
        return { text, carry: input.slice(esc), discarding: false };
      }
      // No terminator inside the cap means the frame runs past this chunk's end;
      // drop the rest, and keep discarding until its terminator arrives.
      text += input.slice(cursor, esc);
      return { text, carry: "", discarding: true };
    }
    // Drop the frame; leave a non-ST ESC terminator for the next pass to keep.
    text += input.slice(cursor, esc);
    cursor = terminator.index + terminator.length;
  }
  return { text, carry: "", discarding: false };
}

const ROOT_KEY = "";

function isAtOrBeneath(id: string, ancestor: string): boolean {
  return id === ancestor || id.startsWith(`${ancestor}/`);
}

/** One terminal's OSC 7501 records. Mutators return whether anything changed. */
export class ProgramStatusRecordSet {
  // Map order doubles as least-recently-updated order: every write re-inserts its key.
  private readonly records = new Map<string, ProgramStatusRecord>();

  apply(report: ProgramStatusReport): boolean {
    if (report.state === "clear") return this.clear(report.id);
    const key = report.id ?? ROOT_KEY;
    // A report replaces its record whole: a key missing here is missing afterwards.
    this.records.delete(key);
    if (this.records.size >= PROGRAM_STATUS_MAX_RECORDS) {
      // Evict the least recently updated, but never the root.
      for (const oldest of this.records.keys()) {
        if (oldest === ROOT_KEY) continue;
        this.records.delete(oldest);
        break;
      }
    }
    this.records.set(key, {
      id: report.id,
      state: report.state,
      ...(report.kind !== undefined ? { kind: report.kind } : {}),
      ...(report.progress !== undefined ? { progress: report.progress } : {}),
      ...(report.app !== undefined ? { app: report.app } : {}),
      ...(report.title !== undefined ? { title: report.title } : {}),
      ...(report.msg !== undefined ? { msg: report.msg } : {}),
    });
    return true;
  }

  /** A root clear empties everything; a child clear takes it and its descendants. */
  clear(id: string | null): boolean {
    if (id === null) return this.reset();
    let changed = false;
    for (const existing of [...this.records.keys()]) {
      if (existing !== ROOT_KEY && isAtOrBeneath(existing, id)) {
        this.records.delete(existing);
        changed = true;
      }
    }
    return changed;
  }

  reset(): boolean {
    const changed = this.records.size > 0;
    this.records.clear();
    return changed;
  }

  root(): ProgramStatusRecord | null {
    return this.records.get(ROOT_KEY) ?? null;
  }

  /** Non-root records, oldest update first. */
  descendants(): ProgramStatusRecord[] {
    return [...this.records.entries()].filter(([key]) => key !== ROOT_KEY).map(([, record]) => record);
  }

  snapshot(): ProgramStatusSnapshot {
    return { root: this.root(), children: this.descendants() };
  }
}
