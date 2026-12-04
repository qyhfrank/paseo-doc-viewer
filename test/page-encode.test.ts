import zlib from "node:zlib";
import { PNG } from "pngjs";
import { describe, expect, it } from "vitest";
import { createPageEncoder } from "../server/page-encode.ts";
import { decodeJpegBytes } from "../server/raster.ts";

const encoder = createPageEncoder(zlib);

function image(width: number, height: number, pixel: (x: number, y: number) => [number, number, number]): Uint8Array {
  const rgbx = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rgbx.set([...pixel(x, y), 255], (y * width + x) * 4);
  }
  return rgbx;
}

// A smooth color gradient with a dark diagonal band: what a photo looks like to the encoder.
const photo = (x: number, y: number): [number, number, number] =>
  Math.abs(x - y) < 6 ? [20, 30, 40] : [(x * 3) & 0xff, (y * 2) & 0xff, 255 - ((x + y) & 0xff)];
// Black strokes on white, like text.
const strokes = (x: number, y: number): [number, number, number] => (y % 12 < 2 && x % 7 !== 0 ? [0, 0, 0] : [255, 255, 255]);

function colorType(png: Uint8Array): number {
  return png[25];
}

function meanError(decoded: Uint8Array, rgbx: Uint8Array): number {
  let total = 0;
  for (let i = 0; i < rgbx.length; i += 4) {
    total += Math.abs(decoded[i] - rgbx[i]) + Math.abs(decoded[i + 1] - rgbx[i + 1]) + Math.abs(decoded[i + 2] - rgbx[i + 2]);
  }
  return total / ((rgbx.length / 4) * 3);
}

describe("page encoder", () => {
  it("writes a color page as an RGB PNG that decodes to the same pixels", () => {
    const rgbx = image(67, 41, photo);
    const png = encoder.png(rgbx, 67, 41);
    expect(colorType(png)).toBe(2);
    const decoded = PNG.sync.read(Buffer.from(png));
    expect([decoded.width, decoded.height]).toEqual([67, 41]);
    expect(Buffer.compare(decoded.data, Buffer.from(rgbx))).toBe(0);
  });

  it("writes a page with no color as a one-channel PNG", () => {
    const rgbx = image(64, 48, strokes);
    const png = encoder.png(rgbx, 64, 48);
    expect(colorType(png)).toBe(0);
    expect(Buffer.compare(PNG.sync.read(Buffer.from(png)).data, Buffer.from(rgbx))).toBe(0);
    expect(png.length).toBeLessThan(encoder.png(image(64, 48, photo), 64, 48).length);
  });

  it("finds a single colored pixel anywhere in the page", () => {
    for (const at of [0, 1000, 64 * 48 - 1]) {
      const rgbx = image(64, 48, strokes);
      rgbx[at * 4 + 2] = 254;
      const png = encoder.png(rgbx, 64, 48);
      expect(colorType(png)).toBe(2);
      expect(Buffer.compare(PNG.sync.read(Buffer.from(png)).data, Buffer.from(rgbx))).toBe(0);
    }
  });

  it("reads pixels from a view that does not start on a word boundary", () => {
    const rgbx = image(16, 16, strokes);
    const shifted = new Uint8Array(rgbx.length + 1).subarray(1);
    shifted.set(rgbx);
    expect(Buffer.compare(Buffer.from(encoder.png(shifted, 16, 16)), Buffer.from(encoder.png(rgbx, 16, 16)))).toBe(0);
  });

  // Sizes that are not multiples of the 16 px block exercise the edge padding.
  it.each([[160, 120], [67, 41], [1, 1], [17, 300]])("writes a color JPEG close to the source at %ix%i", (width, height) => {
    const rgbx = image(width, height, photo);
    const jpeg = encoder.jpeg(rgbx, width, height);
    expect([jpeg[0], jpeg[1], jpeg.at(-2), jpeg.at(-1)]).toEqual([0xff, 0xd8, 0xff, 0xd9]);
    const decoded = decodeJpegBytes(jpeg);
    expect([decoded.width, decoded.height]).toEqual([width, height]);
    if (width > 16 && height > 16) expect(meanError(decoded.data, rgbx)).toBeLessThan(12);
  });

  it("writes a gray JPEG with one component", () => {
    const rgbx = image(90, 70, (x, y) => {
      const value = (x * 2 + y) & 0xff;
      return [value, value, value];
    });
    const jpeg = encoder.jpeg(rgbx, 90, 70);
    const frame = jpeg.findIndex((byte, at) => byte === 0xff && jpeg[at + 1] === 0xc0);
    expect(jpeg[frame + 9]).toBe(1);
    const decoded = decodeJpegBytes(jpeg);
    expect([decoded.width, decoded.height]).toEqual([90, 70]);
    expect(meanError(decoded.data, rgbx)).toBeLessThan(6);
  });

  it("survives the largest coefficients a block can produce", () => {
    const rgbx = image(64, 64, (x, y) => ((x + y) % 2 === 0 ? [255, 0, 255] : [0, 255, 0]));
    const decoded = decodeJpegBytes(encoder.jpeg(rgbx, 64, 64));
    expect([decoded.width, decoded.height]).toEqual([64, 64]);
  });

  it("picks JPEG for a page deflate cannot pack, and PNG when told to", () => {
    const rgbx = image(160, 120, photo);
    const asPhoto = encoder.encode(rgbx, 160, 120, "auto");
    const asText = encoder.encode(rgbx, 160, 120, "png");
    expect(asPhoto.format).toBe("jpeg");
    expect([asPhoto.data[0], asPhoto.data[1]]).toEqual([0xff, 0xd8]);
    expect(asText.format).toBe("png");
    expect([...asText.data.subarray(1, 4)]).toEqual([0x50, 0x4e, 0x47]);
  });

  it("picks PNG for pages deflate packs well: strokes, flat color, and strokes around a small photo", () => {
    const flat = (x: number): [number, number, number] => (x < 80 ? [30, 90, 200] : [250, 250, 250]);
    const inset = (x: number, y: number): [number, number, number] => (x < 30 && y < 30 ? photo(x, y) : strokes(x, y));
    for (const pixel of [strokes, flat, inset]) {
      const rgbx = image(160, 120, pixel);
      expect(encoder.photoLike(rgbx, 160, 120)).toBe(false);
      expect(encoder.encode(rgbx, 160, 120, "auto").format).toBe("png");
    }
  });

  it("ignores the unused fourth byte when it judges a page", () => {
    const rgbx = image(160, 120, () => [255, 255, 255]);
    for (let i = 3; i < rgbx.length; i += 4) rgbx[i] = (i * 7) & 0xff;
    expect(encoder.photoLike(rgbx, 160, 120)).toBe(false);
    expect(encoder.photoLike(image(160, 120, photo), 160, 120)).toBe(true);
  });

  // The PDFium worker runs the encoder from its source text.
  it("works when rebuilt from its own source", () => {
    const rebuilt = new Function(`return (${createPageEncoder.toString()})`)() as typeof createPageEncoder;
    const rgbx = image(40, 40, photo);
    expect(Buffer.compare(Buffer.from(rebuilt(zlib).png(rgbx, 40, 40)), Buffer.from(encoder.png(rgbx, 40, 40)))).toBe(0);
    expect(Buffer.compare(Buffer.from(rebuilt(zlib).jpeg(rgbx, 40, 40)), Buffer.from(encoder.jpeg(rgbx, 40, 40)))).toBe(0);
  });
});
