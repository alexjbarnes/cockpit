"use client";

import Link from "next/link";
import type { ComponentProps } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { IssueKeyLink } from "@/components/issue-key-link";
import { MarkdownCodeBlock } from "@/components/markdown-code-block";
import { MarkdownImage } from "@/components/markdown-image";
import { isAppPath } from "@/lib/app-links";
import { remarkIssueKeys } from "@/lib/remark-issue-keys";
import { remarkPictures } from "@/lib/remark-pictures";
import { cn } from "@/lib/utils";
import type { ChatPicture } from "@/types";

type AnchorProps = React.AnchorHTMLAttributes<HTMLAnchorElement> & { node?: unknown; "data-issue-key"?: string };

/**
 * A link in rendered Markdown. An issue key the issueKeys option linked opens
 * the issue over the session. One to a page of Cockpit's own is followed in
 * the app: opened in a new tab it would leave an installed app for the
 * browser. Every other link opens in a new tab, so following it never loses
 * the page it was on.
 */
function MarkdownLink({ href, node: _node, "data-issue-key": issueKey, ...props }: AnchorProps) {
  if (issueKey) return <IssueKeyLink issueKey={issueKey}>{props.children}</IssueKeyLink>;
  if (href && isAppPath(href)) return <Link {...props} href={href} />;
  return <a {...props} href={href} target="_blank" rel="noopener noreferrer" />;
}

const fullComponents = { pre: MarkdownCodeBlock, a: MarkdownLink, img: MarkdownImage };
const liteComponents = { a: MarkdownLink, img: MarkdownImage };
const FULL_PROSE = "message-prose prose prose-sm max-w-none dark:prose-invert";
// A long path or token with no break in it still wraps rather than widening
// whatever holds it.
const LITE_PROSE = "prose prose-sm max-w-none dark:prose-invert [overflow-wrap:anywhere]";

type TaskToggle = (index: number, checked: boolean) => void;

type InputProps = ComponentProps<"input"> & { node?: unknown };

/**
 * GFM task checkboxes are rendered disabled, so they read as decoration. With
 * a toggle callback each one is enabled and reports its index among the
 * document's task items; the counter runs in render order, the same order
 * toggleTaskItem counts markers in the source.
 */
function taskInput(onTaskToggle: TaskToggle) {
  let index = 0;
  return ({ node: _node, checked, disabled: _disabled, ...props }: InputProps) => {
    if (props.type !== "checkbox") return <input {...props} />;
    const taskIndex = index++;
    return (
      <input
        {...props}
        type="checkbox"
        checked={!!checked}
        onChange={(event) => onTaskToggle(taskIndex, event.target.checked)}
        className="cursor-pointer"
        data-testid={`task-checkbox-${taskIndex}`}
      />
    );
  };
}

interface MarkdownRenderProps {
  content: string;
  variant?: "full" | "lite";
  className?: string;
  /** Makes GFM task-list checkboxes interactive. The index is the item's
   *  position among the document's task items, in source order. */
  onTaskToggle?: TaskToggle;
  /** Links the issue keys this finds (issueKeyMatcher), each opening its
   *  issue over the session. */
  issueKeys?: RegExp | null;
  /** Shows these picture files where the text names them, by the path as the
   *  text writes it. */
  pictures?: Record<string, ChatPicture>;
}

type RemarkPlugins = NonNullable<ComponentProps<typeof ReactMarkdown>["remarkPlugins"]>;

export function MarkdownRender({ content, variant = "full", className, onTaskToggle, issueKeys, pictures }: MarkdownRenderProps) {
  const remarkPlugins: RemarkPlugins = [remarkGfm];
  // Before the issue keys, which cut up the text of a path holding one.
  if (pictures) remarkPlugins.push([remarkPictures, { pictures }]);
  if (issueKeys) remarkPlugins.push([remarkIssueKeys, { matcher: issueKeys }]);
  if (variant === "lite") {
    const components = onTaskToggle ? { ...liteComponents, input: taskInput(onTaskToggle) } : liteComponents;
    return (
      <div className={cn(LITE_PROSE, className)}>
        <ReactMarkdown remarkPlugins={remarkPlugins} components={components}>
          {content}
        </ReactMarkdown>
      </div>
    );
  }
  const components = onTaskToggle ? { ...fullComponents, input: taskInput(onTaskToggle) } : fullComponents;
  return (
    <div className={cn(FULL_PROSE, className)}>
      <ReactMarkdown remarkPlugins={remarkPlugins} components={components}>
        {content}
      </ReactMarkdown>
    </div>
  );
}
