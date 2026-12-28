import { describe, expect, it } from "vitest";
import { isIssueKey, issueKeyMatcher, issuePath, issueWorkflowPath, splitIssueKeys } from "@/lib/issue-keys";

const matcher = issueKeyMatcher(["CK", "ROA"]) as RegExp;

function keys(text: string, m: RegExp = matcher): string[] {
  return splitIssueKeys(text, m).flatMap((part) => (typeof part === "string" ? [] : [part.key]));
}

describe("issueKeyMatcher", () => {
  it("has nothing to match without a project", () => {
    expect(issueKeyMatcher([])).toBeNull();
    expect(issueKeyMatcher(["", "  ", "not-a-prefix", "9X"])).toBeNull();
  });

  it("takes prefixes in any case, trimmed", () => {
    expect(keys("see ck-1 and CK-2", issueKeyMatcher([" ck "]) as RegExp)).toEqual(["CK-2"]);
  });
});

describe("splitIssueKeys", () => {
  it("finds the keys of the projects that exist", () => {
    expect(keys("CK-141 could we take a look at this next, and ROA-12?")).toEqual(["CK-141", "ROA-12"]);
  });

  it("leaves alone what only looks like a key", () => {
    expect(keys("UTF-8, SHA-256, ISO-8601, GPT-4 and AB-12 are not issues")).toEqual([]);
  });

  it("ignores a key that is part of a longer word", () => {
    expect(keys("the worktree cockpit-CK-141, the note CK-141-notes, CK-141a and xCK-141")).toEqual([]);
  });

  it("finds a key between punctuation, in a path or at either end", () => {
    expect(keys("(CK-1), CK-2. CK-3: [CK-4] issue/CK-5")).toEqual(["CK-1", "CK-2", "CK-3", "CK-4", "CK-5"]);
    expect(keys("CK-1,CK-2")).toEqual(["CK-1", "CK-2"]);
  });

  it("does not take a shorter prefix's key from inside a longer one", () => {
    const both = issueKeyMatcher(["RO", "ROA"]) as RegExp;
    expect(keys("ROA-3 and RO-4", both)).toEqual(["ROA-3", "RO-4"]);
  });

  it("keeps the text between the keys, in order", () => {
    expect(splitIssueKeys("Fixed CK-1 and CK-2.", matcher)).toEqual(["Fixed ", { key: "CK-1" }, " and ", { key: "CK-2" }, "."]);
    expect(splitIssueKeys("no keys here", matcher)).toEqual(["no keys here"]);
    expect(splitIssueKeys("CK-7", matcher)).toEqual([{ key: "CK-7" }]);
  });
});

describe("isIssueKey", () => {
  it("is true only for a key on its own", () => {
    expect(isIssueKey("CK-141", matcher)).toBe(true);
    expect(isIssueKey("git checkout issue/CK-141", matcher)).toBe(false);
    expect(isIssueKey("CK-1 CK-2", matcher)).toBe(false);
  });
});

describe("issuePath", () => {
  it("is the issue's own page", () => {
    expect(issuePath("CK-141")).toBe("/issues/CK-141");
  });

  it("can lead to the issue's Workflow card", () => {
    expect(issueWorkflowPath("CK-141")).toBe("/issues/CK-141#workflow");
  });
});
