// A remark plugin that shows the picture files an agent's message names.
//
// `pictures` holds the ones that are there, by the path as the message writes
// it (src/server/chat-pictures.ts). A Markdown image of one shows where it is
// written. Any other mention shows the picture once, under the paragraph, list
// or table that names it: in the text, as a code span, as a link, or on a line
// of its own in a code block that lists nothing else.

import type { ChatPicture } from "@/types";
import { isPicturePath, pathsInText, unescapePath } from "./chat-pictures";
import { splitPathSegments } from "./path";

/** The parts of an mdast node this plugin reads or makes. */
interface MdNode {
  type: string;
  value?: string;
  url?: string;
  alt?: string | null;
  children?: MdNode[];
  data?: { hName?: string; hProperties?: Record<string, string | number> };
}

type Pictures = ReadonlyMap<string, ChatPicture>;

/** An address for the browser rather than a file on the machine Claude is on. */
const NOT_A_FILE = /^(?:(?!file:)[a-z][a-z0-9+.-]+:|\/\/|\/api\/|#|$)/i;

function image({ url, width, height }: ChatPicture, alt: string, marks: Record<string, string> = {}): MdNode {
  return { type: "image", url, alt, data: { hProperties: { width, height, ...marks } } };
}

/** What an image of a file that is not there reads as: its caption and path,
 *  which say more than a broken picture. */
function missingImage(node: MdNode): MdNode {
  const path: MdNode = { type: "inlineCode", value: node.url };
  const children = node.alt ? [{ type: "text", value: `${node.alt} ` }, path] : [path];
  return { type: "emphasis", data: { hName: "span" }, children };
}

/** Load the images written in `node` from where they are served, noting each
 *  in `shown`. */
function placeImages(node: MdNode, pictures: Pictures, shown: Set<string>): void {
  node.children = node.children?.map((child) => {
    if (child.type !== "image") {
      placeImages(child, pictures, shown);
      return child;
    }
    const url = child.url ?? "";
    const picture = pictures.get(url);
    if (picture) {
      shown.add(picture.url);
      return image(picture, child.alt ?? "");
    }
    return NOT_A_FILE.test(url) ? child : missingImage(child);
  });
}

/** The paths `node` names, in order. A link to a picture opens the picture. */
function namedPaths(node: MdNode, pictures: Pictures): string[] {
  const value = node.value ?? "";
  switch (node.type) {
    case "text":
    case "html":
      return pathsInText(value);
    case "inlineCode":
      return [value];
    case "code": {
      const lines = value
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      return lines.every(isPicturePath) ? lines : [];
    }
  }
  const inside = (node.children ?? []).flatMap((child) => namedPaths(child, pictures));
  const target = node.type === "link" ? (node.url ?? "") : "";
  const linked = pictures.get(target);
  if (!linked) return inside;
  node.url = linked.url;
  return [target, ...inside];
}

/** What each picture is called under it: its file's name, with the folder it
 *  is in where another beside it has the same one. */
function captions(paths: string[]): string[] {
  const parts = paths.map((path) => splitPathSegments(unescapePath(path)));
  const names = parts.map((segments) => segments.at(-1) ?? "");
  return parts.map((segments, i) => (names.indexOf(names[i]) === names.lastIndexOf(names[i]) ? names[i] : segments.slice(-2).join("/")));
}

/** The plugin: `[remarkPictures, { pictures }]`. */
export function remarkPictures(options: { pictures: Record<string, ChatPicture> }) {
  const pictures: Pictures = new Map(Object.entries(options.pictures));
  return (tree: MdNode) => {
    const shown = new Set<string>();
    placeImages(tree, pictures, shown);
    tree.children = (tree.children ?? []).flatMap((block) => {
      const paths: string[] = [];
      const found: ChatPicture[] = [];
      for (const path of namedPaths(block, pictures)) {
        const picture = pictures.get(path);
        if (!picture || shown.has(picture.url)) continue;
        shown.add(picture.url);
        paths.push(path);
        found.push(picture);
      }
      if (found.length === 0) return [block];
      const names = captions(paths);
      const row: MdNode = {
        type: "paragraph",
        data: { hName: "div", hProperties: { "data-testid": "message-pictures" } },
        children: found.map((picture, i) => image(picture, names[i], { "data-named": "" })),
      };
      return [block, row];
    });
  };
}
