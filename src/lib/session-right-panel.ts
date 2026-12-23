/** Layout state for the session page's right-hand Files & changes rail. It is
 *  client-only and per session, so it lives in localStorage rather than in the
 *  tabs the server persists. */

export const RIGHT_PANEL_DEFAULT_WIDTH = 300;
export const RIGHT_PANEL_MIN_WIDTH = 220;
export const RIGHT_PANEL_MAX_WIDTH = 480;
/** Viewport width the pure helpers assume when a caller does not give one. */
const DEFAULT_VIEWPORT = 1280;

const OPEN_KEY = "cockpit_session_right_panel_open";
const WIDTH_KEY = "cockpit_session_right_panel_width";

export interface RightPanelState {
  open: boolean;
  width: number;
}

/** The widest the rail may be: a quarter of the viewport, within 220 to 480. */
export function maxRightPanelWidth(viewportWidth: number): number {
  return Math.max(RIGHT_PANEL_MIN_WIDTH, Math.min(RIGHT_PANEL_MAX_WIDTH, Math.floor(viewportWidth * 0.25)));
}

export function clampRightPanelWidth(width: number, viewportWidth: number): number {
  const clamped = Math.max(RIGHT_PANEL_MIN_WIDTH, Math.min(maxRightPanelWidth(viewportWidth), Math.round(width)));
  return Number.isFinite(clamped) ? clamped : RIGHT_PANEL_DEFAULT_WIDTH;
}

export function parseRightPanelState(open: string | null, width: string | null, viewportWidth: number = DEFAULT_VIEWPORT): RightPanelState {
  const parsed = width !== null && /^\d+$/.test(width.trim()) ? Number(width) : RIGHT_PANEL_DEFAULT_WIDTH;
  return { open: open !== "0", width: clampRightPanelWidth(parsed, viewportWidth) };
}

function currentViewport(): number {
  return typeof window === "undefined" ? DEFAULT_VIEWPORT : window.innerWidth;
}

/** Storage is read per call and a failure only affects that call, so one
 *  blocked read cannot poison the ones after it. */
export function readRightPanelState(sessionId: string): RightPanelState {
  try {
    const storage = globalThis.localStorage;
    return parseRightPanelState(
      storage.getItem(`${OPEN_KEY}:${sessionId}`),
      storage.getItem(`${WIDTH_KEY}:${sessionId}`),
      currentViewport(),
    );
  } catch {
    return { open: true, width: RIGHT_PANEL_DEFAULT_WIDTH };
  }
}

export function writeRightPanelState(sessionId: string, state: RightPanelState): void {
  try {
    const storage = globalThis.localStorage;
    storage.setItem(`${OPEN_KEY}:${sessionId}`, state.open ? "1" : "0");
    storage.setItem(`${WIDTH_KEY}:${sessionId}`, String(Math.round(state.width)));
  } catch {
    // storage unavailable: the layout lasts as long as the page does
  }
}
