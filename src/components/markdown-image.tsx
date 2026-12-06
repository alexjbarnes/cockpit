"use client";

import { useState } from "react";
import { ImageLightbox } from "@/components/image-lightbox";
import { cn } from "@/lib/utils";

type MarkdownImageProps = Omit<React.ImgHTMLAttributes<HTMLImageElement>, "src"> & { src?: string | Blob; node?: unknown };

/**
 * An image in rendered Markdown, and a picture attached to an issue: shown
 * small where it was written, with its caption under it, and opened over the
 * page when pressed. Opening it in a new tab would leave an installed app for
 * the browser.
 *
 * Everything is a span or a button so it can sit inside the paragraph Markdown
 * puts an image in, and several written together sit side by side.
 */
export function MarkdownImage({ src, alt, node: _node, className, ...props }: MarkdownImageProps) {
  const [open, setOpen] = useState(false);
  if (typeof src !== "string" || !src) return null;
  const caption = alt?.trim() ?? "";
  return (
    <span className="not-prose my-1 mr-2 inline-flex max-w-full flex-col align-top">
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
          className={cn("max-h-72 w-auto max-w-full rounded-md border bg-muted object-contain", className)}
        />
      </button>
      {caption && <span className="mt-1 text-xs text-muted-foreground">{caption}</span>}
      {open && <ImageLightbox src={src} alt={caption} onClose={() => setOpen(false)} />}
    </span>
  );
}
