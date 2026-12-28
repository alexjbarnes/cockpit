import type { ChatMessage } from "@/types";

/**
 * Whether a message is the summary Claude Code writes in place of a
 * conversation it compacted. The CLI marks it. In a transcript from before it
 * did, the summary is the user entry straight after the compaction's marker,
 * the transcript's own marker and not the page's stand-in for it, which the
 * user's next message can follow.
 */
export function isCompactionSummary(message: ChatMessage, before: ChatMessage | undefined): boolean {
  if (message.isCompactSummary) return true;
  return message.role === "user" && before?.content === "__compacted__" && !before.id.startsWith("compact-done-");
}
