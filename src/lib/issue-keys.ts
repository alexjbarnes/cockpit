// Finding issue keys, like CK-141 or ROA-12, in text.
//
// A key is a project's prefix, a hyphen and a number, and only the prefixes of
// projects that exist count. So UTF-8, SHA-256 or ISO-8601 never become links,
// and nothing has to be asked of the agent: any message, old or new, written by
// Claude or typed by a person, is read the same way.

/** A key found in text. */
export interface IssueKeyPart {
  key: string;
}

/**
 * The pattern that finds the keys of projects with these prefixes, or null
 * when there are none. A key must stand on its own: `cockpit-CK-141` (a
 * worktree's folder) and `CK-141-notes` are not keys. Group 1 is the character
 * before the key, kept so no lookbehind is needed; group 2 is the key.
 */
export function issueKeyMatcher(prefixes: Iterable<string>): RegExp | null {
  const valid = new Set<string>();
  for (const prefix of prefixes) {
    const upper = typeof prefix === "string" ? prefix.trim().toUpperCase() : "";
    if (/^[A-Z][A-Z0-9]*$/.test(upper)) valid.add(upper);
  }
  if (valid.size === 0) return null;
  const alternatives = [...valid].sort((a, b) => b.length - a.length || a.localeCompare(b));
  return new RegExp(`(^|[^A-Za-z0-9_-])((?:${alternatives.join("|")})-\\d+)(?![A-Za-z0-9_-])`, "g");
}

/** `text` cut into its plain runs and the keys between them, in order. */
export function splitIssueKeys(text: string, matcher: RegExp): Array<string | IssueKeyPart> {
  const parts: Array<string | IssueKeyPart> = [];
  let last = 0;
  for (const match of text.matchAll(matcher)) {
    const start = (match.index ?? 0) + match[1].length;
    if (start > last) parts.push(text.slice(last, start));
    parts.push({ key: match[2] });
    last = start + match[2].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

/** Whether `text` is one key and nothing else, as in a `CK-141` code span. */
export function isIssueKey(text: string, matcher: RegExp): boolean {
  const parts = splitIssueKeys(text, matcher);
  return parts.length === 1 && typeof parts[0] !== "string";
}

/** The issue's own page. */
export function issuePath(key: string): string {
  return `/issues/${encodeURIComponent(key)}`;
}

/** The Workflow card on an issue's page, by its id. */
export const WORKFLOW_ANCHOR = "workflow";

/** Where a workflow's notifications lead: the issue, at its Workflow card,
 *  which says what is happening and is where a person steps in. */
export function issueWorkflowPath(key: string): string {
  return `${issuePath(key)}#${WORKFLOW_ANCHOR}`;
}
