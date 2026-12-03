// GFM recognises a task-list item only when the marker is followed by
// whitespace AND content; a bare `- [ ]` renders as literal text. The regex
// mirrors that so the nth match here is the nth checkbox react-markdown draws.
// Blockquote prefixes and ordered markers are included.
const TASK_LINE = /^(\s*(?:>[ \t]*)*)([-*+]|\d+[.)])([ \t]+)\[([ xX])\](?=[ \t]+\S)/;

/**
 * Toggle the nth GFM task-list item in a markdown document, in source order.
 * The index is the position of the checkbox as rendered, so clicking the nth
 * box on the page maps to the nth marker here. Returns the input unchanged
 * when there is no such item, or when it is already in the requested state.
 */
export function toggleTaskItem(markdown: string, index: number, checked: boolean): string {
  if (!Number.isInteger(index) || index < 0) return markdown;
  let seen = 0;
  let lineStart = 0;
  while (lineStart <= markdown.length) {
    const newline = markdown.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? markdown.length : newline;
    const line = markdown.slice(lineStart, lineEnd);
    const match = TASK_LINE.exec(line);
    if (match) {
      if (seen === index) {
        if ((match[4].toLowerCase() === "x") === checked) return markdown;
        // The state character is the one just inside the opening bracket.
        const stateAt = lineStart + match[1].length + match[2].length + match[3].length + 1;
        return markdown.slice(0, stateAt) + (checked ? "x" : " ") + markdown.slice(stateAt + 1);
      }
      seen++;
    }
    if (newline === -1) break;
    lineStart = newline + 1;
  }
  return markdown;
}
