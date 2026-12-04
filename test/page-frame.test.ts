import { describe, expect, it } from "vitest";
import { decodePageFrame, encodePageFrame, type PageFrame } from "../shared/page-frame.ts";

const frame: PageFrame = {
  format: "jpeg",
  width: 1536,
  height: 70_000,
  index: 149,
  pageCount: 150,
  revision: "1f4a-18c9b2d3e4f-18c9b2d3e50",
  image: Uint8Array.from({ length: 300 }, (_, i) => i & 0xff),
};

describe("page frame", () => {
  it("round-trips every field and the image bytes", () => {
    const decoded = decodePageFrame(encodePageFrame(frame));
    expect({ ...decoded, image: [...decoded.image] }).toEqual({ ...frame, image: [...frame.image] });
    expect(decodePageFrame(encodePageFrame({ ...frame, format: "png", revision: "" })).format).toBe("png");
  });

  it("decodes a frame that sits inside a larger buffer", () => {
    const encoded = encodePageFrame(frame);
    const padded = new Uint8Array(encoded.length + 7);
    padded.set(encoded, 5);
    const decoded = decodePageFrame(padded.subarray(5, 5 + encoded.length));
    expect(decoded.revision).toBe(frame.revision);
    expect([...decoded.image]).toEqual([...frame.image]);
  });

  it("rejects frames it cannot read", () => {
    const encoded = encodePageFrame(frame);
    expect(() => decodePageFrame(encoded.subarray(0, 10))).toThrow("Unsupported page frame");
    expect(() => decodePageFrame(Uint8Array.from(encoded, (byte, i) => (i === 0 ? 9 : byte)))).toThrow("Unsupported page frame");
    expect(() => decodePageFrame(Uint8Array.from(encoded, (byte, i) => (i === 1 ? 7 : byte)))).toThrow("Malformed page frame");
    expect(() => decodePageFrame(encoded.subarray(0, 20 + frame.revision.length))).toThrow("Malformed page frame");
  });

  it("refuses a revision it could not write as one byte per character", () => {
    expect(() => encodePageFrame({ ...frame, revision: "révision" })).toThrow("short ASCII");
  });
});
