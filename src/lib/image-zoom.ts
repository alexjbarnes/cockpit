/** The image lightbox's zoom arithmetic, kept pure so pinch and wheel gestures
 *  can be tested without a browser. All points and translations are in CSS
 *  pixels; a translation is the image centre's offset from the viewport centre. */

export interface Point {
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

export const MIN_ZOOM = 1;
export const MAX_ZOOM = 8;

export function clampZoom(scale: number): number {
  if (!Number.isFinite(scale)) return MIN_ZOOM;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, scale));
}

/** The size the image is fitted to when scale is 1, never upscaled past its
 *  own pixels. */
export function fitSize(natural: Size, viewport: Size): Size {
  if (natural.width <= 0 || natural.height <= 0 || viewport.width <= 0 || viewport.height <= 0) {
    return { width: 0, height: 0 };
  }
  const scale = Math.min(viewport.width / natural.width, viewport.height / natural.height, 1);
  return { width: natural.width * scale, height: natural.height * scale };
}

/** The zoom that draws the image at its intrinsic pixels. Equal to 1 when the
 *  image already fits without scaling. */
export function actualZoom(fit: Size, natural: Size): number {
  if (fit.width <= 0 || natural.width <= 0) return MIN_ZOOM;
  return clampZoom(natural.width / fit.width);
}

/**
 * The translation that leaves the image pixel under `point` under it after
 * scaling from `from` to `to`, with the image centred on `center`.
 */
export function zoomAround(point: Point, center: Point, translate: Point, from: number, to: number): Point {
  const ratio = from === 0 ? 1 : to / from;
  return {
    x: point.x - center.x - (point.x - center.x - translate.x) * ratio,
    y: point.y - center.y - (point.y - center.y - translate.y) * ratio,
  };
}

/** Stop a zoomed image being dragged off its viewport: an edge cannot move
 *  inside the viewport while the image is larger than it in that direction. */
export function clampPan(translate: Point, fit: Size, scale: number, viewport: Size): Point {
  const maxX = Math.max(0, (fit.width * scale - viewport.width) / 2);
  const maxY = Math.max(0, (fit.height * scale - viewport.height) / 2);
  const x = Math.min(maxX, Math.max(-maxX, translate.x));
  const y = Math.min(maxY, Math.max(-maxY, translate.y));
  // Normalise -0: the x axis clamps -0 to 0, and a test can tell the difference.
  return { x: x === 0 ? 0 : x, y: y === 0 ? 0 : y };
}
