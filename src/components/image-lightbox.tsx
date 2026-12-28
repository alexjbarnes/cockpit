"use client";

import { Maximize2, Minimize2, Minus, Plus, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Dialog } from "@/components/ui/dialog";
import { actualZoom, clampPan, clampZoom, fitSize, type Point, type Size, zoomAround } from "@/lib/image-zoom";
import { isSvgAddress } from "@/lib/markdown-images";
import { cn } from "@/lib/utils";

/**
 * A picture opened over the page it is on. It starts fitted to the screen and
 * can be zoomed with the buttons, the wheel, a double click, or a two-finger
 * pinch on a phone; drag it to move a zoomed image around. One component is
 * used everywhere a picture opens so a screenshot reads the same in chat, an
 * issue, a plan and the file viewer.
 */
export function ImageLightbox({ src, alt, onClose, onDelete }: { src: string; alt: string; onClose: () => void; onDelete?: () => void }) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [natural, setNatural] = useState<Size>({ width: 0, height: 0 });
  const [viewport, setViewport] = useState<Size>({ width: 0, height: 0 });
  const fit = useMemo(() => fitSize(natural, viewport), [natural, viewport]);
  const actual = actualZoom(fit, natural);
  const [view, setView] = useState({ scale: 1, x: 0, y: 0 });

  // Gesture handlers run between renders, so they read the latest values from refs.
  const viewRef = useRef(view);
  viewRef.current = view;
  const fitRef = useRef(fit);
  fitRef.current = fit;
  const viewportSizeRef = useRef(viewport);
  viewportSizeRef.current = viewport;

  const reset = useCallback(() => setView({ scale: 1, x: 0, y: 0 }), []);

  const zoomTo = useCallback((next: number, point?: Point) => {
    setView((v) => {
      const center = { x: viewportSizeRef.current.width / 2, y: viewportSizeRef.current.height / 2 };
      const scale = clampZoom(next);
      const moved = zoomAround(point ?? center, center, { x: v.x, y: v.y }, v.scale, scale);
      const panned = clampPan(moved, fitRef.current, scale, viewportSizeRef.current);
      return { scale, x: panned.x, y: panned.y };
    });
  }, []);

  // A new picture, or a rotated phone, starts fitted again.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const measure = () => {
      setViewport({ width: el.clientWidth, height: el.clientHeight });
      setView({ scale: 1, x: 0, y: 0 });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Wheel zooms around the pointer. Native listener because React's wheel
  // handler is passive, and preventDefault is what stops the page scrolling.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const point = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      const center = { x: rect.width / 2, y: rect.height / 2 };
      setView((v) => {
        const scale = clampZoom(v.scale * Math.exp(-e.deltaY * 0.0015));
        const moved = zoomAround(point, center, { x: v.x, y: v.y }, v.scale, scale);
        const panned = clampPan(moved, fitRef.current, scale, { width: rect.width, height: rect.height });
        return { scale, x: panned.x, y: panned.y };
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const pointers = useRef(new Map<number, Point>());
  const gesture = useRef<{
    startDistance: number;
    startMidpoint: Point;
    startScale: number;
    startX: number;
    startY: number;
  } | null>(null);

  const beginGesture = useCallback(() => {
    const points = [...pointers.current.values()];
    const v = viewRef.current;
    if (points.length >= 2) {
      const [a, b] = points;
      gesture.current = {
        startDistance: Math.hypot(a.x - b.x, a.y - b.y),
        startMidpoint: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
        startScale: v.scale,
        startX: v.x,
        startY: v.y,
      };
    } else if (points.length === 1) {
      gesture.current = { startDistance: 0, startMidpoint: points[0], startScale: v.scale, startX: v.x, startY: v.y };
    } else {
      gesture.current = null;
    }
  }, []);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // A synthetic pointer has nothing to capture; the in-element events still work.
    }
    beginGesture();
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture.current;
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!g || !rect) return;
    const center = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    const points = [...pointers.current.values()];
    const viewportSize = { width: rect.width, height: rect.height };

    if (points.length >= 2) {
      const [a, b] = points;
      const distance = Math.hypot(a.x - b.x, a.y - b.y);
      const midpoint = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const scale = clampZoom(g.startScale * (g.startDistance > 0 ? distance / g.startDistance : 1));
      const ratio = g.startScale > 0 ? scale / g.startScale : 1;
      const moved = {
        x: midpoint.x - center.x - (g.startMidpoint.x - center.x - g.startX) * ratio,
        y: midpoint.y - center.y - (g.startMidpoint.y - center.y - g.startY) * ratio,
      };
      const panned = clampPan(moved, fitRef.current, scale, viewportSize);
      setView({ scale, x: panned.x, y: panned.y });
    } else if (points.length === 1 && viewRef.current.scale > 1) {
      const moved = { x: g.startX + (e.clientX - g.startMidpoint.x), y: g.startY + (e.clientY - g.startMidpoint.y) };
      const panned = clampPan(moved, fitRef.current, viewRef.current.scale, viewportSize);
      setView((v) => ({ ...v, x: panned.x, y: panned.y }));
    }
  };

  const endPointer = (e: React.PointerEvent<HTMLDivElement>) => {
    pointers.current.delete(e.pointerId);
    beginGesture();
  };

  const percent = Math.round(view.scale * 100);
  const atActual = Math.abs(view.scale - actual) < 0.01;
  const canActual = actual > 1.01;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()} className="max-w-6xl">
      <div
        className="flex h-[calc(100dvh-6rem)] max-h-full min-h-0 flex-col overflow-hidden rounded-lg border bg-background text-foreground shadow-lg"
        data-testid="image-lightbox"
      >
        <div className="flex shrink-0 items-center gap-0.5 border-b px-2 py-1.5">
          <span className="min-w-0 flex-1 truncate px-1 text-sm">{alt}</span>
          <button
            type="button"
            onClick={() => zoomTo(view.scale / 1.4)}
            disabled={view.scale <= 1.001}
            aria-label="Zoom out"
            className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-30"
            data-testid="image-lightbox-zoom-out"
          >
            <Minus className="h-4 w-4" />
          </button>
          <span className="w-10 text-center text-xs tabular-nums text-muted-foreground" data-testid="image-lightbox-scale">
            {percent}%
          </span>
          <button
            type="button"
            onClick={() => zoomTo(view.scale * 1.4)}
            disabled={view.scale >= 7.999}
            aria-label="Zoom in"
            className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-30"
            data-testid="image-lightbox-zoom-in"
          >
            <Plus className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => (atActual ? reset() : zoomTo(actual))}
            disabled={!canActual}
            title={canActual ? (atActual ? "Fit to screen" : "Full size") : "Already at full size"}
            aria-label={atActual ? "Fit to screen" : "Full size"}
            className="flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-30"
            data-testid="image-lightbox-size"
          >
            {atActual ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
            <span className="hidden sm:inline">{atActual ? "Fit to screen" : "Full size"}</span>
          </button>
          {onDelete && (
            <button
              type="button"
              onClick={onDelete}
              aria-label="Remove picture"
              className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-destructive"
              data-testid="image-lightbox-delete"
            >
              <Trash2 className="h-4 w-4" />
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
            data-testid="image-lightbox-close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div
          ref={viewportRef}
          className="relative min-h-0 flex-1 touch-none select-none overflow-hidden bg-muted/40"
          data-testid="image-lightbox-viewport"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endPointer}
          onPointerCancel={endPointer}
          onDoubleClick={(e) => {
            if (viewRef.current.scale > 1.01) {
              reset();
              return;
            }
            const rect = e.currentTarget.getBoundingClientRect();
            zoomTo(2.5, { x: e.clientX - rect.left, y: e.clientY - rect.top });
          }}
        >
          <div className="absolute inset-0 flex items-center justify-center">
            <img
              src={src}
              alt={alt}
              draggable={false}
              onLoad={(e) => {
                setNatural({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight });
                setView({ scale: 1, x: 0, y: 0 });
              }}
              className={cn("max-h-full max-w-full select-none object-contain", isSvgAddress(src) && "bg-white")}
              style={{
                transform: `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.scale})`,
                transformOrigin: "center center",
                cursor: view.scale > 1 ? "grab" : "zoom-in",
                willChange: "transform",
              }}
              data-testid="image-lightbox-image"
            />
          </div>
        </div>
      </div>
    </Dialog>
  );
}
