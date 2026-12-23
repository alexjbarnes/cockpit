import { describe, expect, it } from "vitest";
import { headerActionsVisibility } from "@/lib/header-actions";

describe("headerActionsVisibility", () => {
  it("hideActions: true -> nothing shows", () => {
    expect(headerActionsVisibility({ hideActions: true })).toEqual({
      showSessionActions: false,
      showUsage: false,
    });
  });

  it("neither flag -> everything shows", () => {
    expect(headerActionsVisibility({})).toEqual({
      showSessionActions: true,
      showUsage: true,
    });
  });

  it("undefined config -> nothing shows (guard)", () => {
    expect(headerActionsVisibility(undefined as any)).toEqual({
      showSessionActions: false,
      showUsage: false,
    });
  });
});
