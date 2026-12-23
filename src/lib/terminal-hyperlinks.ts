/**
 * ghostty-web 0.4.0 can loop forever inside its WASM on OSC 8 hyperlinks:
 * resizing a terminal whose buffer holds them never returns
 * (coder/ghostty-web#240), and a write dense with them spins the same way
 * (#186). Either one freezes the whole page, since the terminal runs on its
 * main thread. Claude Code prints file paths and URLs as OSC 8 links, so a
 * Claude TUI tab, even one hidden behind the chat, could lock cockpit up for
 * good. Upstream Ghostty fixed it in 1.3, but no ghostty-web release carries
 * that yet, so the links are taken out of the stream before it reaches the
 * terminal. The link text stays where it was; only its target goes.
 */

const OSC8 = "\x1b]8;";
const BEL = 0x07;
const ESC = 0x1b;
// CAN and SUB cut a control string short, and the terminal carries on.
const CAN = 0x18;
const SUB = 0x1a;

export interface HyperlinkStripper {
  /** The chunk with its OSC 8 sequences removed. A sequence the chunk ends
   *  inside of is finished from the next chunk, so a link split across two
   *  websocket frames is removed too. */
  push(chunk: string): string;
  /** Forget a sequence left open, for a stream that starts again (a replay). */
  reset(): void;
}

export function createHyperlinkStripper(): HyperlinkStripper {
  // The start of a stream that may be an OSC 8 opener, held until the next
  // chunk says whether it is one.
  let held = "";
  // Inside a link's control string, which is dropped up to its terminator.
  let inLink = false;
  // Inside a link, the previous chunk ended on ESC: a backslash next ends the link.
  let escPending = false;

  /** The index just past the link's terminator in `text`, from `from`, or
   *  -1 when the text ends first. A link cut short by CAN, SUB or a new
   *  escape sequence ends just before it, so that byte still reaches the
   *  terminal. */
  function linkEnd(text: string, from: number): number {
    for (let i = from; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code === BEL) return i + 1;
      if (code === CAN || code === SUB) return i;
      if (code === ESC) {
        if (i + 1 === text.length) {
          escPending = true;
          return -1;
        }
        return text[i + 1] === "\\" ? i + 2 : i;
      }
    }
    return -1;
  }

  return {
    push(chunk) {
      // An empty chunk says nothing about what a held byte starts.
      if (chunk === "") return "";
      let text = held + chunk;
      held = "";
      let from = 0;
      if (inLink) {
        if (escPending) {
          escPending = false;
          inLink = false;
          // ESC and a backslash end the link. ESC and anything else start a
          // new sequence, which the terminal needs to see.
          if (text.startsWith("\\")) from = 1;
          else text = `\x1b${text}`;
        } else {
          const end = linkEnd(text, 0);
          if (end === -1) return "";
          inLink = false;
          from = end;
        }
      }
      if (from === 0 && !text.includes("\x1b")) return text;

      let out = "";
      for (;;) {
        const start = text.indexOf(OSC8, from);
        if (start === -1) break;
        out += text.slice(from, start);
        const end = linkEnd(text, start + OSC8.length);
        if (end === -1) {
          inLink = true;
          return out;
        }
        from = end;
      }
      text = text.slice(from);
      // A chunk that ends partway into an opener ("\x1b", "\x1b]", "\x1b]8")
      // holds that part back until the next chunk completes or rules it out.
      for (let length = OSC8.length - 1; length > 0; length--) {
        if (text.endsWith(OSC8.slice(0, length))) {
          held = text.slice(text.length - length);
          return out + text.slice(0, text.length - length);
        }
      }
      return out + text;
    },
    reset() {
      held = "";
      inLink = false;
      escPending = false;
    },
  };
}
