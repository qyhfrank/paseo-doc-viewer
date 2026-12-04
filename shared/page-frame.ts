// A rendered PDF page as the bytes pdf.page answers with: a fixed header, the file revision, then the
// encoded image. Numbers are little-endian.
//
//   0  frame version      4  width   u32     12  page index  u32     20  revision, ASCII
//   1  format             8  height  u32     16  page count  u32         then the image
//   2  revision length u16

export type PageImageFormat = "png" | "jpeg";

export interface PageFrame {
  format: PageImageFormat;
  width: number;
  height: number;
  index: number;
  pageCount: number;
  revision: string;
  image: Uint8Array;
}

const FRAME_VERSION = 1;
const HEADER_BYTES = 20;
const FORMATS: readonly PageImageFormat[] = ["png", "jpeg"];

export const PAGE_IMAGE_MIME_TYPES = { png: "image/png", jpeg: "image/jpeg" } as const;

export function encodePageFrame(frame: PageFrame): Uint8Array<ArrayBuffer> {
  const { revision, image } = frame;
  if (revision.length > 0xffff || /[^\x00-\x7f]/.test(revision)) throw new Error("Page frame revision must be short ASCII");
  const bytes = new Uint8Array(HEADER_BYTES + revision.length + image.length);
  const view = new DataView(bytes.buffer);
  bytes[0] = FRAME_VERSION;
  bytes[1] = FORMATS.indexOf(frame.format);
  view.setUint16(2, revision.length, true);
  view.setUint32(4, frame.width, true);
  view.setUint32(8, frame.height, true);
  view.setUint32(12, frame.index, true);
  view.setUint32(16, frame.pageCount, true);
  for (let i = 0; i < revision.length; i++) bytes[HEADER_BYTES + i] = revision.charCodeAt(i);
  bytes.set(image, HEADER_BYTES + revision.length);
  return bytes;
}

// The image is a view into `bytes`, not a copy.
export function decodePageFrame(bytes: Uint8Array): PageFrame {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < HEADER_BYTES || bytes[0] !== FRAME_VERSION) throw new Error("Unsupported page frame");
  const format = FORMATS[bytes[1]];
  const imageStart = HEADER_BYTES + view.getUint16(2, true);
  if (!format || imageStart >= bytes.length) throw new Error("Malformed page frame");
  let revision = "";
  for (let i = HEADER_BYTES; i < imageStart; i++) revision += String.fromCharCode(bytes[i]);
  return {
    format,
    width: view.getUint32(4, true),
    height: view.getUint32(8, true),
    index: view.getUint32(12, true),
    pageCount: view.getUint32(16, true),
    revision,
    image: bytes.subarray(imageStart),
  };
}
