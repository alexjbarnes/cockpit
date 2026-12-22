// A remark plugin that turns issue keys in Markdown into links to the issue.
//
// Keys in plain text become links, and so does a code span that holds a key
// and nothing else (`CK-141`), which is how agents often write one. Code
// blocks, longer code spans, existing links and raw HTML are left alone. Each
// link carries data-issue-key, which MarkdownRender's link component uses to
// open the issue over the session.

import { isIssueKey, issuePath, splitIssueKeys } from "./issue-keys";

/** The parts of an mdast node this plugin reads or makes. */
interface MdNode {
  type: string;
  value?: string;
  url?: string;
  children?: MdNode[];
  data?: { hProperties?: Record<string, string> };
}

/** Nodes whose text is never searched for keys. */
const LEAVE_ALONE = new Set(["link", "linkReference", "definition", "code", "html", "image", "imageReference"]);

function issueLink(key: string, children: MdNode[]): MdNode {
  return { type: "link", url: issuePath(key), children, data: { hProperties: { "data-issue-key": key } } };
}

function linkKeys(node: MdNode, matcher: RegExp): void {
  if (!node.children || LEAVE_ALONE.has(node.type)) return;
  let changed = false;
  const children: MdNode[] = [];
  for (const child of node.children) {
    if (child.type === "text" && child.value) {
      const parts = splitIssueKeys(child.value, matcher);
      if (parts.every((part) => typeof part === "string")) {
        children.push(child);
        continue;
      }
      changed = true;
      for (const part of parts) {
        children.push(typeof part === "string" ? { type: "text", value: part } : issueLink(part.key, [{ type: "text", value: part.key }]));
      }
    } else if (child.type === "inlineCode" && child.value && isIssueKey(child.value, matcher)) {
      changed = true;
      children.push(issueLink(child.value, [child]));
    } else {
      linkKeys(child, matcher);
      children.push(child);
    }
  }
  if (changed) node.children = children;
}

/** The plugin: `[remarkIssueKeys, { matcher }]`. A null matcher changes nothing. */
export function remarkIssueKeys(options: { matcher: RegExp | null }) {
  return (tree: MdNode) => {
    if (options.matcher) linkKeys(tree, options.matcher);
  };
}
