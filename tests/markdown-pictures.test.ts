// Picture files named in rendered Markdown are shown where they are named,
// through the remark plugin MarkdownRender adds for a chat message (CK-140).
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
import type { ChatPicture } from "@/types";

/** Pictures at these paths, each served from /p/<its name>. */
function at(...paths: string[]): Record<string, ChatPicture> {
  return Object.fromEntries(paths.map((path) => [path, { url: `/p/${path.replace(/\W+/g, "-")}`, width: 1200, height: 800 }]));
}

function render(content: string, pictures: Record<string, ChatPicture> | undefined, issueKeys: RegExp | null = null): string {
  return renderToStaticMarkup(React.createElement(MarkdownRender, { content, pictures, issueKeys }));
}

/** Each picture's address in the order shown, with | where a row of them starts. */
function shown(html: string): string {
  return [...html.matchAll(/data-testid="message-pictures"|<img[^>]*? src="([^"]*)"/g)].map((m) => m[1] ?? "|").join(" ");
}

/** What is written under each picture. */
function captions(html: string): string[] {
  return [...html.matchAll(/<span class="mt-1[^"]*">([^<]*)</g)].map((m) => m[1]);
}

describe("MarkdownRender with pictures", () => {
  it.each([
    ["in the text", "Saved to /tmp/a.png."],
    ["as a code span", "Saved to `/tmp/a.png`."],
    ["in bold", "Saved to **/tmp/a.png**."],
    ["as a link", "Saved [the shot](/tmp/a.png)."],
    ["alone in a code block", "```\n/tmp/a.png\n```"],
    ["in a list", "- desktop: `/tmp/a.png`"],
    ["in a table", "| Page | Shot |\n|---|---|\n| Home | /tmp/a.png |"],
  ])("shows one named %s under what names it", (_name, content) => {
    const html = render(`${content}\n\nAfter.`, at("/tmp/a.png"));
    expect(shown(html)).toBe("| /p/-tmp-a-png");
    expect(html.indexOf("<img")).toBeLessThan(html.indexOf("After."));
    expect(html).toContain("a.png</span>");
  });

  it("holds its place before it loads", () => {
    const html = render("`/tmp/a.png`", at("/tmp/a.png"));
    expect(html).toContain("width:min(1200px, 22.5rem)");
    expect(html).toContain("aspect-ratio:auto 1200 / 800");
    expect(html).toContain("max-h-60");
  });

  it("puts white behind an SVG, which is mostly drawn for a white page", () => {
    const [svg, png] = ["/tmp/a.svg", "/tmp/a.png"].map((file) =>
      render(file, { [file]: { url: `/read?path=${file}&t=1`, width: 1, height: 1 } }),
    );
    expect(svg).toContain("bg-white");
    expect(png).not.toContain("bg-white");
  });

  it("puts a list's pictures together, in order, each called by its file", () => {
    const html = render("- /tmp/b.png\n- /tmp/a.png", at("/tmp/a.png", "/tmp/b.png"));
    expect(shown(html)).toBe("| /p/-tmp-b-png /p/-tmp-a-png");
    expect(captions(html)).toEqual(["b.png", "a.png"]);
  });

  it("tells files of one name apart by their folders", () => {
    const html = render(
      "/tmp/before/home.png /tmp/after/home.png /tmp/x.png",
      at("/tmp/before/home.png", "/tmp/after/home.png", "/tmp/x.png"),
    );
    expect(captions(html)).toEqual(["before/home.png", "after/home.png", "x.png"]);
  });

  it("shows each once, however often and however it is named", () => {
    const pictures = at("/tmp/a.png");
    pictures["a.png"] = pictures["/tmp/a.png"];
    expect(shown(render("`/tmp/a.png` and a.png\n\nAgain: /tmp/a.png", pictures))).toBe("| /p/-tmp-a-png");
  });

  it("shows a Markdown image where it is written, with its own caption", () => {
    const html = render("Saved `/tmp/a.png`.\n\n![On a phone](/tmp/a.png)", at("/tmp/a.png"));
    expect(shown(html)).toBe("/p/-tmp-a-png");
    expect(html).toContain("On a phone</span>");
    expect(html).toContain("aspect-ratio:auto 1200 / 800");
  });

  it("opens the picture from a link to it", () => {
    expect(render("[the shot](/tmp/a.png)", at("/tmp/a.png"))).toContain('href="/p/-tmp-a-png"');
  });

  it("says what an image whose file is gone was, rather than break", () => {
    const html = render("![On a phone](/tmp/gone.png) ![](shots/gone.png)", {});
    expect(html).not.toContain("<img");
    expect(html).toContain("On a phone <code>/tmp/gone.png</code>");
    expect(html).toContain("<code>shots/gone.png</code>");
  });

  it("leaves an image from the web, or one Cockpit serves, alone", () => {
    const content = "![](https://example.com/a.png) ![](/api/inbox/1/attachments/2)";
    expect(shown(render(content, {}))).toBe("https://example.com/a.png /api/inbox/1/attachments/2");
  });

  it("leaves a path in a command or among other code alone", () => {
    expect(shown(render("`rm /tmp/a.png`\n\n```\ncp /tmp/a.png /tmp/b\n```", at("/tmp/a.png")))).toBe("");
  });

  it("shows nothing for a path with no picture there", () => {
    expect(render("Saved to `/tmp/gone.png`, constructor and [x](toString).", {})).not.toContain("message-pictures");
  });

  it("finds a path holding an issue key, which is linked as well", () => {
    const html = render("Saved to /tmp/CK-140.png for CK-140", at("/tmp/CK-140.png"), issueKeyMatcher(["CK"]));
    expect(shown(html)).toBe("| /p/-tmp-CK-140-png");
    expect(html).toContain('data-issue-key="CK-140"');
  });

  it("changes nothing outside a chat", () => {
    expect(render("![x](/tmp/a.png)", undefined)).toContain('src="/tmp/a.png"');
  });
});
