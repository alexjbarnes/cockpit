import { describe, expect, it } from "vitest";
import {
  createProgramStatusScanner,
  PROGRAM_STATUS_MAX_RECORDS,
  PROGRAM_STATUS_QUERY_REPLY,
  ProgramStatusRecordSet,
  parseProgramStatusBody,
  stripProgramStatusFrames,
} from "@/lib/program-status";

const b64 = (text: string): string => Buffer.from(text, "utf-8").toString("base64");

describe("parseProgramStatusBody", () => {
  it("parses the query and a report with state and app", () => {
    expect(parseProgramStatusBody("?")).toEqual({ type: "query" });
    expect(parseProgramStatusBody(" ? ")).toEqual({ type: "query" });
    expect(parseProgramStatusBody("state=idle:app=claude-code")).toEqual({
      type: "report",
      report: { id: null, state: "idle", app: "claude-code" },
    });
  });

  it("parses a blocked report's kind, progress and base64 text", () => {
    const parsed = parseProgramStatusBody(
      `state=blocked:kind=question:progress=40:app=claude-code:title=${b64("Review the README")}:msg=${b64("answer: Which colour? (Red · Blue)")}`,
    );
    expect(parsed).toEqual({
      type: "report",
      report: {
        id: null,
        state: "blocked",
        kind: "question",
        progress: 40,
        app: "claude-code",
        title: "Review the README",
        msg: "answer: Which colour? (Red · Blue)",
      },
    });
  });

  it("parses a child id and the root clear state", () => {
    const child = parseProgramStatusBody("id=agent-1/sub-2:state=working");
    expect(child).toEqual({ type: "report", report: { id: "agent-1/sub-2", state: "working" } });
    expect(parseProgramStatusBody("state=clear")).toEqual({ type: "report", report: { id: null, state: "clear" } });
    expect(parseProgramStatusBody("id=agent-1:state=clear")).toEqual({
      type: "report",
      report: { id: "agent-1", state: "clear" },
    });
  });

  it("keeps a kind only on a blocked report and progress only while live", () => {
    expect(parseProgramStatusBody("state=working:kind=permission")).toEqual({
      type: "report",
      report: { id: null, state: "working" },
    });
    expect(parseProgramStatusBody("state=done:progress=50")).toEqual({
      type: "report",
      report: { id: null, state: "done" },
    });
    expect(parseProgramStatusBody("state=blocked:progress=101")).toEqual({
      type: "report",
      report: { id: null, state: "blocked" },
    });
  });

  it("rejects a report with no state, an unknown state, or an over-cap body", () => {
    expect(parseProgramStatusBody("app=claude-code")).toBeNull();
    expect(parseProgramStatusBody("state=busy")).toBeNull();
    expect(parseProgramStatusBody(`state=idle:msg=${"a".repeat(5000)}`)).toBeNull();
  });

  it("rejects a malformed id rather than letting it overwrite the root", () => {
    expect(parseProgramStatusBody("id=:state=working")).toBeNull();
    expect(parseProgramStatusBody(`id=${"a".repeat(33)}:state=working`)).toBeNull();
    expect(parseProgramStatusBody(`id=${Array.from({ length: 9 }, (_, i) => `s${i}`).join("/")}:state=working`)).toBeNull();
    expect(parseProgramStatusBody("id=has space:state=working")).toBeNull();
  });

  it("rejects bad base64, invalid UTF-8 and decoded control characters", () => {
    expect(parseProgramStatusBody("state=blocked:msg=abcde")).toBeNull();
    expect(parseProgramStatusBody("state=blocked:msg=abc=def")).toBeNull();
    expect(parseProgramStatusBody(`state=blocked:msg=${Buffer.from([0xff]).toString("base64")}`)).toBeNull();
    expect(parseProgramStatusBody(`state=blocked:msg=${b64("\u0000")}`)).toBeNull();
    expect(parseProgramStatusBody(`state=blocked:msg=${b64("\u009b")}`)).toBeNull();
  });

  it("skips a malformed pair and keeps the rest of the report", () => {
    expect(parseProgramStatusBody("state=idle:NOPE:app=claude-code")).toEqual({
      type: "report",
      report: { id: null, state: "idle", app: "claude-code" },
    });
  });
});

describe("createProgramStatusScanner", () => {
  it("reports two frames in one chunk in order", () => {
    const scan = createProgramStatusScanner();
    const events = scan("\x1b]7501;state=idle:app=claude-code\x07\x1b]7501;state=working\x1b\\");
    expect(events.map((e) => e.type)).toEqual(["report", "report"]);
    expect(events[0].type === "report" && events[0].report.state).toBe("idle");
    expect(events[1].type === "report" && events[1].report.state).toBe("working");
  });

  it("carries a frame split across three chunks", () => {
    const scan = createProgramStatusScanner();
    expect(scan("\x1b]75")).toEqual([]);
    expect(scan("01;state=blocked:kind=permission:msg=YWJj")).toEqual([]);
    const events = scan("\x07");
    expect(events).toHaveLength(1);
    expect(events[0].type === "report" && events[0].report.state).toBe("blocked");
    expect(events[0].type === "report" && events[0].report.kind).toBe("permission");
  });

  it("parses a BEL-terminated, an ST-terminated and an aborted frame", () => {
    const scan = createProgramStatusScanner();
    expect(scan("\x1b]7501;state=done\x07")).toHaveLength(1);
    expect(scan("\x1b]7501;state=idle\x1b\\")).toHaveLength(1);
    expect(scan("\x1b]7501;state=blocked\x18")).toEqual([]);
    expect(scan("\x1b]7501;state=blocked\x1a")).toEqual([]);
  });

  it("produces exactly one query event for the 7501 query", () => {
    const scan = createProgramStatusScanner();
    const events = scan("\x1b]7501;?\x07");
    expect(events).toEqual([{ type: "query", offset: 9 }]);
  });

  it("has no event for DA1, XTVERSION, DECRQM or another OSC", () => {
    const scan = createProgramStatusScanner();
    expect(scan("\x1b[>0q\x1b[?u\x1b[c\x1b[?2026$p\x1b]0;a title\x07")).toEqual([]);
  });

  it("drops an over-cap frame whole", () => {
    const scan = createProgramStatusScanner();
    expect(scan(`\x1b]7501;state=blocked:msg=${"a".repeat(5000)}`)).toEqual([]);
    // The scanner is still usable after discarding the runaway frame.
    expect(scan("\x1b]7501;state=idle\x07")).toHaveLength(1);
  });
});

describe("stripProgramStatusFrames", () => {
  it("removes complete query and report frames and keeps surrounding text", () => {
    const input = "before\x1b]7501;?\x07middle\x1b]7501;state=blocked:msg=YWJj\x1b\\after";
    expect(stripProgramStatusFrames(input)).toEqual({ text: "beforemiddleafter", carry: "", discarding: false });
  });

  it("holds a split frame out of the buffer until the next chunk", () => {
    const first = stripProgramStatusFrames("screen\x1b]7501;state=blocked:msg=YW");
    expect(first.text).toBe("screen");
    expect(first.carry).toBe("\x1b]7501;state=blocked:msg=YW");
    const second = stripProgramStatusFrames(`${first.carry}Jj\x07next`);
    expect(second).toEqual({ text: "next", carry: "", discarding: false });
  });

  it("holds a split introducer too", () => {
    const first = stripProgramStatusFrames("screen\x1b]75");
    expect(first).toEqual({ text: "screen", carry: "\x1b]75", discarding: false });
    const second = stripProgramStatusFrames(`${first.carry}01;state=idle\x07`);
    expect(second).toEqual({ text: "", carry: "", discarding: false });
  });

  it("keeps discarding an over-cap frame split across chunks", () => {
    const first = stripProgramStatusFrames(`\x1b]7501;state=blocked:msg=${"A".repeat(4200)}`);
    expect(first).toEqual({ text: "", carry: "", discarding: true });
    // The old frame's body continues in the next chunk, with no ESC of its own.
    const second = stripProgramStatusFrames(`${"A".repeat(800)}\x07visible`, first.discarding);
    expect(second).toEqual({ text: "visible", carry: "", discarding: false });
  });

  it("holds a trailing ESC while discarding, so the next chunk can finish ST", () => {
    const first = stripProgramStatusFrames(`\x1b]7501;state=blocked:msg=${"A".repeat(4200)}`);
    const second = stripProgramStatusFrames(`tail\x1b`, first.discarding);
    expect(second).toEqual({ text: "", carry: "\x1b", discarding: true });
    const third = stripProgramStatusFrames(`${second.carry}\\visible`, second.discarding);
    expect(third).toEqual({ text: "visible", carry: "", discarding: false });
  });

  it("leaves other OSC and CSI sequences alone", () => {
    const input = "\x1b]0;title\x07\x1b[2J\x1b[?25lhello";
    expect(stripProgramStatusFrames(input)).toEqual({ text: input, carry: "", discarding: false });
  });
});

describe("ProgramStatusRecordSet", () => {
  it("applies root and child reports and replaces a record whole", () => {
    const set = new ProgramStatusRecordSet();
    set.apply({ id: null, state: "idle", app: "claude-code" });
    set.apply({ id: "agent-1", state: "working", title: "Review", msg: "step 1" });
    expect(set.root()).toEqual({ id: null, state: "idle", app: "claude-code" });
    expect(set.descendants()).toEqual([{ id: "agent-1", state: "working", title: "Review", msg: "step 1" }]);
    set.apply({ id: "agent-1", state: "done" });
    expect(set.descendants()).toEqual([{ id: "agent-1", state: "done" }]);
  });

  it("clears a child and its descendants, or everything for a root clear", () => {
    const set = new ProgramStatusRecordSet();
    set.apply({ id: null, state: "working" });
    set.apply({ id: "agent-1", state: "working" });
    set.apply({ id: "agent-1/sub", state: "working" });
    set.apply({ id: "agent-2", state: "working" });
    expect(set.clear("agent-1")).toBe(true);
    expect(set.descendants()).toEqual([{ id: "agent-2", state: "working" }]);
    expect(set.clear("agent-2")).toBe(true);
    expect(set.descendants()).toEqual([]);
    expect(set.root()?.state).toBe("working");
    expect(set.apply({ id: null, state: "clear" })).toBe(true);
    expect(set.root()).toBeNull();
  });

  it(`caps at ${PROGRAM_STATUS_MAX_RECORDS} records without evicting the root`, () => {
    const set = new ProgramStatusRecordSet();
    set.apply({ id: null, state: "working" });
    for (let i = 0; i < PROGRAM_STATUS_MAX_RECORDS - 1; i++) set.apply({ id: `child-${i}`, state: "working" });
    expect(set.descendants()).toHaveLength(PROGRAM_STATUS_MAX_RECORDS - 1);
    // One more child evicts the least recently updated child, not the root.
    set.apply({ id: "newest", state: "working" });
    expect(set.root()?.state).toBe("working");
    expect(set.descendants()).toHaveLength(PROGRAM_STATUS_MAX_RECORDS - 1);
    expect(set.descendants().some((r) => r.id === "child-0")).toBe(false);
    expect(set.descendants().some((r) => r.id === "newest")).toBe(true);
  });

  it("keeps a recently updated record and evicts the actually-oldest child", () => {
    const set = new ProgramStatusRecordSet();
    set.apply({ id: null, state: "working" });
    for (let i = 0; i < PROGRAM_STATUS_MAX_RECORDS - 1; i++) set.apply({ id: `child-${i}`, state: "working" });
    set.apply({ id: "child-0", state: "done" });
    set.apply({ id: "newest", state: "working" });
    expect(set.descendants().some((r) => r.id === "child-0")).toBe(true);
    expect(set.descendants().some((r) => r.id === "child-1")).toBe(false);
  });

  it("snapshots the root and children", () => {
    const set = new ProgramStatusRecordSet();
    expect(set.snapshot()).toEqual({ root: null, children: [] });
    set.apply({ id: null, state: "blocked", kind: "auth", msg: "Sign in" });
    expect(set.snapshot()).toEqual({
      root: { id: null, state: "blocked", kind: "auth", msg: "Sign in" },
      children: [],
    });
  });
});

describe("PROGRAM_STATUS_QUERY_REPLY", () => {
  it("lists every state and kind and ends with ST", () => {
    expect(PROGRAM_STATUS_QUERY_REPLY).toBe("\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\");
  });
});
