// Finding the picture files an agent's message names. An agent that takes a
// screenshot or draws a chart says where it saved the file, and a path on its
// own shows nothing, so the chat shows the picture under the text naming it.
//
// The server reads a message's Markdown for whatever could be such a path and
// keeps the ones that are there (src/server/chat-pictures.ts). The page looks
// those up as they are written and places them (remark-pictures.ts). Nothing
// is asked of the agent, so messages from before this show theirs too.

/** A name ending in one of the image types the chat shows. */
const PICTURE_FILE = /[^/\\]\.(?:png|jpe?g|gif|webp|svg)$/i;

/** What sets a path apart from the text around it. */
const AROUND_A_PATH = /[\s"'`“”‘’()[\]{}<>|*,;=]+/;

/** Whether `text`, taken whole, could be the path of a picture. */
export function isPicturePath(text: string): boolean {
  return PICTURE_FILE.test(text);
}

/** The words of `text` without the punctuation around them. A path with no
 *  space in it is one word. */
export function wordsIn(text: string): string[] {
  return text.split(AROUND_A_PATH).map((word) => word.replace(/[.:!?]+$/, ""));
}

/** The words of plain text that could be the path of a picture. */
export function pathsInText(text: string): string[] {
  return wordsIn(text).filter(isPicturePath);
}

/**
 * Everything in `markdown` that could be the path of a picture, as it is
 * written. A path with spaces in it counts where a code span or a link's
 * target says where it ends.
 */
export function picturePaths(markdown: string): string[] {
  // Most messages name none, and a long transcript has thousands.
  if (!/\.(?:png|jpe?g|gif|webp|svg)/i.test(markdown)) return [];
  const found = new Set(pathsInText(markdown));
  const marked = [
    ...markdown.matchAll(/(?<ticks>`+)(?<path>[^`\n]+)\k<ticks>/g),
    ...markdown.matchAll(/\]\(\s*<(?<path>[^<>\n]+)>/g),
    ...markdown.matchAll(/\]\(\s*(?<path>(?:[^\s()<>]|\([^\s()<>]*\))+)/g),
  ];
  for (const { groups } of marked) {
    const path = groups?.path.trim() ?? "";
    if (isPicturePath(path)) found.add(path);
  }
  return [...found];
}

/** `path` with its percent escapes read, as a link's target can write a space
 *  as %20, or as it is when they are not escapes. */
export function unescapePath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}
