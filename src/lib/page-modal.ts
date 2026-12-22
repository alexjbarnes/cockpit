/**
 * The page modal: with the `modalPagesEnabled` setting on (its default), a
 * page opened from inside another (an issue from a session's list, a session's
 * insights) opens in a modal over the current page instead of replacing it. The modal shows the real page in
 * an iframe, and the document inside talks to the one outside through
 * postMessage.
 */

/** The modal's iframe name. Set on the frame, it marks the document inside as
 *  embedded for its whole life, through every navigation made within it. */
export const PAGE_MODAL_FRAME_NAME = "cockpit-page-modal";

/** Sections the modal shows, by first path segment: the footer's pages and the
 *  ones their pages link to. Anything else, such as a session, the home page or
 *  a review, opens in the main window. */
const MODAL_SECTIONS = new Set([
  "jobs",
  "inbox",
  "issues",
  "workflows",
  "insights",
  "settings",
  "agents",
  "commands",
  "hooks",
  "skills",
  "mcp-servers",
  "plugins",
  "claude-md",
]);

export function isModalPath(pathname: string): boolean {
  return MODAL_SECTIONS.has(pathname.split("/")[1] ?? "");
}

/** From the embedded document to the window holding the modal. `expand` asks
 *  for the large box while something inside needs the room, such as an
 *  issue's plan under review, and for the page's own box again after. */
export type PageModalMessage =
  | { type: "ready" }
  | { type: "close" }
  | { type: "open-in-app"; url: string }
  | { type: "expand"; expanded: boolean };

const SOURCE = "cockpit-page-modal";

export function pageModalMessage(msg: PageModalMessage): PageModalMessage & { source: string } {
  return { source: SOURCE, ...msg };
}

/** Send a message from the embedded document to the window holding it. */
export function postToPageModal(msg: PageModalMessage): void {
  window.parent.postMessage(pageModalMessage(msg), window.location.origin);
}

/** The message, or null for anything else a window might be sent. A url must
 *  be a path on this origin. */
export function parsePageModalMessage(data: unknown): PageModalMessage | null {
  if (typeof data !== "object" || data === null) return null;
  const d = data as Record<string, unknown>;
  if (d.source !== SOURCE) return null;
  if (d.type === "ready" || d.type === "close") return { type: d.type };
  if (d.type === "open-in-app" && typeof d.url === "string" && d.url.startsWith("/") && !d.url.startsWith("//")) {
    return { type: "open-in-app", url: d.url };
  }
  if (d.type === "expand" && typeof d.expanded === "boolean") return { type: "expand", expanded: d.expanded };
  return null;
}
