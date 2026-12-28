"use client";

import { type CSSProperties, useState } from "react";
import { ImageLightbox } from "@/components/image-lightbox";
import { isSvgAddress } from "@/lib/markdown-images";
import { cn } from "@/lib/utils";

type MarkdownImageProps = Omit<React.ImgHTMLAttributes<HTMLImageElement>, "src"> & {
  src?: string | Blob;
  node?: unknown;
  /** One of the pictures shown under the text that names them (remarkPictures). */
  "data-named"?: string;
};

/** The box a picture of this size fills when it is at most `maxHeight` rem
 *  high, held for it while it loads. Undefined when its size is not known. */
function boxFor(width: string | number | undefined, height: string | number | undefined, maxHeight: number): CSSProperties | undefined {
  const ratio = Number(width) / Number(height);
  if (!(ratio > 0 && ratio < Number.POSITIVE_INFINITY)) return undefined;
  return { width: `min(${width}px, ${maxHeight * ratio}rem)`, height: "auto", aspectRatio: `auto ${width} / ${height}` };
}

/**
 * An image in rendered Markdown, a picture file named in the chat, and a
 * picture attached to an issue: shown small where it was written, with its
 * caption under it, and opened over the page when pressed. Opening it in a new
 * tab would leave an installed app for the browser. Given its size, it takes
 * its place before it has loaded, so nothing under it moves.
 *
 * Everything is a span or a button so it can sit inside the paragraph Markdown
 * puts an image in, and several written together sit side by side. Pictures
 * named in the chat are the size of pasted ones, and a file name longer than
 * its picture wraps under it, so two phone screenshots fit across a phone.
 */
export function MarkdownImage({ src, alt, node: _node, className, width, height, "data-named": named, ...props }: MarkdownImageProps) {
  const [open, setOpen] = useState(false);
  if (typeof src !== "string" || !src) return null;
  const caption = alt?.trim() ?? "";
  const small = named !== undefined;
  return (
    <span className={cn("not-prose my-1 mr-2 inline-flex max-w-full flex-col align-top", small && "min-w-20")}>
      <button
        type="button"
        onClick={(e) => {
          // Not a tap on whatever holds it: in a plan that would select the block.
          e.stopPropagation();
          setOpen(true);
        }}
        aria-label={caption ? `Open the picture: ${caption}` : "Open the picture"}
        className="cursor-zoom-in self-start rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="markdown-image"
      >
        <img
          {...props}
          src={src}
          alt={caption}
          loading="lazy"
          style={boxFor(width, height, small ? 15 : 18)}
          className={cn(
            "w-auto max-w-full rounded-md border object-contain",
            small ? "max-h-60" : "max-h-72",
            isSvgAddress(src) ? "bg-white" : "bg-muted",
            className,
          )}
        />
      </button>
      {caption && (
        <span className={cn("mt-1 text-xs text-muted-foreground", small && "w-0 min-w-full [overflow-wrap:anywhere]")}>{caption}</span>
      )}
      {open && <ImageLightbox src={src} alt={caption} onClose={() => setOpen(false)} />}
    </span>
  );
}
