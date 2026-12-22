// Issue keys in rendered Markdown become links to the issue, through the
// remark plugin MarkdownRender adds when given a matcher.

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/sessions/s1",
  useSearchParams: () => new URLSearchParams(),
}));

import { MarkdownRender } from "@/components/markdown-render";
import { issueKeyMatcher } from "@/lib/issue-keys";

const matcher = issueKeyMatcher(["CK"]);

function render(content: string, issueKeys: RegExp | null = matcher): string {
  return renderToStaticMarkup(React.createElement(MarkdownRender, { content, issueKeys }));
}

function links(html: string): string[] {
  return [...html.matchAll(/data-issue-key="([^"]+)"/g)].map((m) => m[1]);
}

describe("MarkdownRender with issue keys", () => {
  it("links a key in the text to its issue", () => {
    const html = render("I fixed CK-141 today.");
    expect(html).toContain('href="/issues/CK-141"');
    expect(links(html)).toEqual(["CK-141"]);
    expect(html).toContain('data-testid="issue-key-link"');
  });

  it("links keys inside emphasis, lists and tables", () => {
    const html = render("**CK-1** and _CK-2_\n\n- CK-3\n\n| a |\n|---|\n| CK-4 |");
    expect(links(html)).toEqual(["CK-1", "CK-2", "CK-3", "CK-4"]);
  });

  it("links a code span that is just a key, keeping it code", () => {
    const html = render("Moved `CK-9` to Done.");
    expect(links(html)).toEqual(["CK-9"]);
    expect(html).toMatch(/<a[^>]*data-issue-key="CK-9"[^>]*><code>CK-9<\/code><\/a>/);
  });

  it("leaves code blocks, longer code spans and existing links alone", () => {
    const html = render(
      "```\ngit checkout issue/CK-1\n```\n\nRun `git log CK-2..main` or see [the plan](/issues/CK-3) and https://example.com/CK-4",
    );
    expect(links(html)).toEqual([]);
    expect(html).toContain('href="/issues/CK-3"');
  });

  it("leaves what only looks like a key alone", () => {
    expect(links(render("UTF-8 and SHA-256 and ZZ-1"))).toEqual([]);
  });

  it("links nothing without a matcher, as everywhere but the chat", () => {
    expect(links(render("I fixed CK-141 today.", null))).toEqual([]);
    expect(render("I fixed CK-141 today.", null)).not.toContain("/issues/CK-141");
  });
});
