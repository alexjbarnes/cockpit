import { describe, expect, it, vi } from "vitest";
import {
  clampRightPanelWidth,
  maxRightPanelWidth,
  parseRightPanelState,
  RIGHT_PANEL_DEFAULT_WIDTH,
  readRightPanelState,
  writeRightPanelState,
} from "@/lib/session-right-panel";

function fakeStorage() {
  const store = new Map<string, string>();
  return {
    store,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
  };
}

describe("maxRightPanelWidth", () => {
  it("is a quarter of the viewport within 220 and 480", () => {
    expect(maxRightPanelWidth(1280)).toBe(320);
    expect(maxRightPanelWidth(1600)).toBe(400);
    expect(maxRightPanelWidth(1920)).toBe(480);
    expect(maxRightPanelWidth(3000)).toBe(480);
    expect(maxRightPanelWidth(600)).toBe(220);
  });
});

describe("clampRightPanelWidth", () => {
  it("clamps into the minimum and the viewport cap", () => {
    expect(clampRightPanelWidth(100, 1280)).toBe(220);
    expect(clampRightPanelWidth(900, 1280)).toBe(320);
    expect(clampRightPanelWidth(300, 1280)).toBe(300);
    expect(clampRightPanelWidth(300.4, 1280)).toBe(300);
  });

  it("falls back to the default for a width that is not a number", () => {
    expect(clampRightPanelWidth(Number.NaN, 1280)).toBe(RIGHT_PANEL_DEFAULT_WIDTH);
  });
});

describe("parseRightPanelState", () => {
  it("defaults to open at 300 when nothing is stored", () => {
    expect(parseRightPanelState(null, null, 1280)).toEqual({ open: true, width: 300 });
    expect(parseRightPanelState(null, null)).toEqual({ open: true, width: 300 });
  });

  it("reads a closed flag and ignores a width that is not an integer", () => {
    expect(parseRightPanelState("0", "invalid", 1280)).toEqual({ open: false, width: 300 });
    expect(parseRightPanelState("1", "-5", 1280)).toEqual({ open: true, width: 300 });
    expect(parseRightPanelState("1", "12.5", 1280)).toEqual({ open: true, width: 300 });
  });

  it("clamps the stored width to the viewport", () => {
    expect(parseRightPanelState("1", "600", 1920).width).toBe(480);
    expect(parseRightPanelState("1", "600", 1280).width).toBe(320);
    expect(parseRightPanelState("1", "50", 1280).width).toBe(220);
  });
});

describe("readRightPanelState and writeRightPanelState", () => {
  it("round-trips both keys for one session without touching another", () => {
    const storage = fakeStorage();
    vi.stubGlobal("localStorage", storage);
    try {
      writeRightPanelState("a", { open: false, width: 260 });
      expect(readRightPanelState("a")).toEqual({ open: false, width: 260 });
      expect(storage.store.get("cockpit_session_right_panel_open:a")).toBe("0");
      expect(storage.store.get("cockpit_session_right_panel_width:a")).toBe("260");
      expect(readRightPanelState("b")).toEqual({ open: true, width: 300 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("returns the defaults when reading throws, and recovers on the next call", () => {
    let broken = true;
    const storage = fakeStorage();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => {
        if (broken) throw new Error("blocked");
        return storage.getItem(key);
      },
      setItem: storage.setItem,
    });
    try {
      expect(readRightPanelState("a")).toEqual({ open: true, width: 300 });
      writeRightPanelState("a", { open: false, width: 250 });
      broken = false;
      expect(readRightPanelState("a")).toEqual({ open: false, width: 250 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not throw when writing throws", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota");
      },
    });
    try {
      expect(() => writeRightPanelState("a", { open: true, width: 300 })).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("uses the window width for the cap when there is a window", () => {
    const storage = fakeStorage();
    storage.setItem("cockpit_session_right_panel_width:a", "480");
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", { innerWidth: 1600 });
    try {
      expect(readRightPanelState("a").width).toBe(400);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
