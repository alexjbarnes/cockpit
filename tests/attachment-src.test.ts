import { describe, expect, it } from "vitest";
import { attachmentSrc } from "@/lib/attachment-src";

describe("attachmentSrc", () => {
  it("loads a linked picture from its link", () => {
    expect(attachmentSrc({ mediaType: "image/png", data: "", url: "/api/attachments/x.png" })).toBe("/api/attachments/x.png");
  });

  it("shows a picture sent inline from its data", () => {
    expect(attachmentSrc({ mediaType: "image/jpeg", data: "AAAA" })).toBe("data:image/jpeg;base64,AAAA");
  });
});
