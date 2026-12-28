"use client";

import type { ReactNode } from "react";
import { useOpenIssue } from "@/hooks/use-open-issue";
import { issuePath, splitIssueKeys } from "@/lib/issue-keys";
import { cn } from "@/lib/utils";

/**
 * An issue key in a chat message, as a link to the issue. A click opens the
 * issue over the session in the page modal, as a row of the session's issues
 * list does, and closing it comes back to the chat; where there is no modal it
 * goes to the issue's page. A modified or middle click is left to the browser.
 */
export function IssueKeyLink({ issueKey, children, className }: { issueKey: string; children?: ReactNode; className?: string }) {
  const openIssue = useOpenIssue();
  return (
    <a
      href={issuePath(issueKey)}
      data-issue-key={issueKey}
      data-testid="issue-key-link"
      className={className}
      onClick={(event) => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        openIssue(issueKey);
      }}
    >
      {children ?? issueKey}
    </a>
  );
}

/** Plain text with its issue keys as links, for text that is not Markdown,
 *  like a message the user typed. */
export function IssueKeyText({ text, matcher, linkClassName }: { text: string; matcher: RegExp | null; linkClassName?: string }) {
  if (!matcher) return <>{text}</>;
  const parts = splitIssueKeys(text, matcher);
  return (
    <>
      {parts.map((part, i) =>
        typeof part === "string" ? (
          part
        ) : (
          <IssueKeyLink key={i} issueKey={part.key} className={cn("underline underline-offset-2", linkClassName)} />
        ),
      )}
    </>
  );
}
