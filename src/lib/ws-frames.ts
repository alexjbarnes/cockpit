// Large websocket messages go out in parts.
//
// A browser hands a websocket message to the page only once all of it has
// arrived. The page counts its socket dead when nothing has arrived for five
// seconds after a ping (ws-health), and the pong queues behind whatever the
// server sent first, so one large message on a slow link looked exactly like a
// dead socket: a session's history never finished arriving, and each new
// socket was sent all of it again (GitHub #97). In parts, every part that
// arrives shows the socket is alive, and the page puts the message back
// together before any handler sees it.

/** Characters per part. A link then needs only a few KB a second to show a
 *  part inside the pong deadline. */
export const FRAME_PART_CHARS = 16 * 1024;

/** Starts a part. A whole message is JSON, which starts with "{". */
const PART_MARK = "\u0002";

/**
 * `payload` as the messages to send: itself when it is small, otherwise parts
 * of the form `\u0002<id>:<index>:<count>\n<slice>`. `id` tells one parted
 * message from another.
 */
export function splitFrame(payload: string, id: number, size = FRAME_PART_CHARS): string[] {
  const step = Math.max(2, size);
  if (payload.length <= step) return [payload];
  const slices: string[] = [];
  let start = 0;
  while (start < payload.length) {
    let end = Math.min(start + step, payload.length);
    // Never between the two halves of a surrogate pair: half of one is not
    // valid text, and the socket would send a replacement character instead.
    const last = payload.charCodeAt(end - 1);
    if (end < payload.length && last >= 0xd800 && last <= 0xdbff) end--;
    slices.push(payload.slice(start, end));
    start = end;
  }
  return slices.map((slice, index) => `${PART_MARK}${id}:${index}:${slices.length}\n${slice}`);
}

/** Puts parted messages back together. One per socket. */
export class FrameAssembler {
  private pending = new Map<number, { parts: string[]; received: number }>();

  /** The whole message that `data` completes, `data` itself when it was never
   *  parted, or null while a parted one is still arriving. */
  accept(data: string): string | null {
    if (!data.startsWith(PART_MARK)) return data;
    const newline = data.indexOf("\n");
    if (newline < 0) return null;
    const [id, index, count] = data.slice(PART_MARK.length, newline).split(":").map(Number);
    if (!Number.isInteger(id) || !Number.isInteger(index) || !Number.isInteger(count) || index < 0 || index >= count) {
      return null;
    }
    let entry = this.pending.get(id);
    if (!entry) {
      entry = { parts: new Array(count), received: 0 };
      this.pending.set(id, entry);
    }
    if (entry.parts[index] === undefined) entry.received++;
    entry.parts[index] = data.slice(newline + 1);
    if (entry.received < count) return null;
    this.pending.delete(id);
    return entry.parts.join("");
  }
}
