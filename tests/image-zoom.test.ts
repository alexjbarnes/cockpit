import { describe, expect, it } from "vitest";
import { actualZoom, clampPan, clampZoom, fitSize, MAX_ZOOM, MIN_ZOOM, zoomAround } from "@/lib/image-zoom";

describe("clampZoom", () => {
  it("keeps zoom between fit and the maximum", () => {
    expect(clampZoom(0.2)).toBe(MIN_ZOOM);
    expect(clampZoom(2.5)).toBe(2.5);
    expect(clampZoom(99)).toBe(MAX_ZOOM);
    expect(clampZoom(Number.NaN)).toBe(MIN_ZOOM);
  });
});

describe("fitSize", () => {
  it("fits a large picture to the viewport", () => {
    expect(fitSize({ width: 4000, height: 3000 }, { width: 400, height: 300 })).toEqual({ width: 400, height: 300 });
  });

  it("never upscales a picture smaller than the viewport", () => {
    expect(fitSize({ width: 100, height: 50 }, { width: 400, height: 300 })).toEqual({ width: 100, height: 50 });
  });

  it("returns nothing until both sizes are known", () => {
    expect(fitSize({ width: 0, height: 0 }, { width: 400, height: 300 })).toEqual({ width: 0, height: 0 });
    expect(fitSize({ width: 400, height: 300 }, { width: 0, height: 0 })).toEqual({ width: 0, height: 0 });
  });
});

describe("actualZoom", () => {
  it("is the scale that draws the image at its own pixels", () => {
    expect(actualZoom({ width: 400, height: 300 }, { width: 4000, height: 3000 })).toBe(MAX_ZOOM);
    expect(actualZoom({ width: 800, height: 600 }, { width: 1600, height: 1200 })).toBe(2);
  });

  it("is 1 when the image already fits without scaling", () => {
    expect(actualZoom({ width: 100, height: 50 }, { width: 100, height: 50 })).toBe(1);
    expect(actualZoom({ width: 0, height: 0 }, { width: 100, height: 50 })).toBe(1);
  });
});

describe("zoomAround", () => {
  it("keeps the image still when zooming at its centre", () => {
    const moved = zoomAround({ x: 200, y: 150 }, { x: 200, y: 150 }, { x: 0, y: 0 }, 1, 2);
    expect(moved).toEqual({ x: 0, y: 0 });
  });

  it("keeps the pixel under an off-centre pointer in place", () => {
    // At scale 1 the pixel 100px right of centre is under the pointer. At
    // scale 2 the image moves left by 100 so that the same pixel stays there.
    const moved = zoomAround({ x: 300, y: 150 }, { x: 200, y: 150 }, { x: 0, y: 0 }, 1, 2);
    expect(moved).toEqual({ x: -100, y: 0 });
  });
});

describe("clampPan", () => {
  const fit = { width: 400, height: 300 };

  it("does not let a fitted picture move", () => {
    expect(clampPan({ x: 50, y: -50 }, fit, 1, { width: 400, height: 300 })).toEqual({ x: 0, y: 0 });
  });

  it("lets a zoomed picture move only as far as its edges", () => {
    const viewport = { width: 300, height: 200 };
    expect(clampPan({ x: 1000, y: 1000 }, fit, 2, viewport)).toEqual({ x: 250, y: 200 });
    expect(clampPan({ x: -1000, y: -1000 }, fit, 2, viewport)).toEqual({ x: -250, y: -200 });
  });
});
