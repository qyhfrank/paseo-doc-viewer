import type { PageImageFormat } from "../shared/page-frame";

export interface PageDeflate {
  deflateSync(data: Uint8Array, options: { level: number }): Uint8Array;
}

export interface PageEncoder {
  // `rgbx` holds 4 bytes per pixel, red first; the fourth is ignored. A page whose pixels are all gray
  // is written with one channel. `auto` writes a page that looks like a photo as JPEG.
  encode(rgbx: Uint8Array, width: number, height: number, format: "auto" | "png"): { format: PageImageFormat; data: Uint8Array };
  photoLike(rgbx: Uint8Array, width: number, height: number): boolean;
  png(rgbx: Uint8Array, width: number, height: number): Uint8Array;
  jpeg(rgbx: Uint8Array, width: number, height: number): Uint8Array;
}

// Encodes rendered pages. The PDFium worker runs this from its source text, so it must not refer to
// anything outside its own body except globals; zlib is passed in.
//
// PNG rows are stored unfiltered and deflated at level 3: a 1536 px text page renders and encodes in
// about 20 ms, where adaptive filters at level 6 took 180. JPEG is baseline with the standard Huffman
// tables, chroma halved in both directions.
export function createPageEncoder(zlib: PageDeflate): PageEncoder {
  const PNG_DEFLATE_LEVEL = 3;
  const JPEG_QUALITY = 80;
  const PHOTO_BYTES_PER_PIXEL = 0.75;
  const SAMPLE_BANDS = 8;
  const SAMPLE_BAND_ROWS = 8;

  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }

  function crc32(bytes: Uint8Array, start: number, end: number): number {
    let c = 0xffffffff;
    for (let i = start; i < end; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  // The pixels as 32-bit words, red in the low byte.
  function words(rgbx: Uint8Array, count: number): Uint32Array {
    const aligned = rgbx.byteOffset % 4 === 0 ? rgbx : rgbx.slice();
    return new Uint32Array(aligned.buffer, aligned.byteOffset, count);
  }

  // Deflate packs text and line art to a fraction of a byte per pixel, and a photo, a noisy scan or a
  // gradient hardly at all. A few bands of rows, deflated, tell which kind the page is.
  function sampleBytesPerPixel(rgbx: Uint8Array, width: number, height: number): number {
    const rows = Math.min(height, SAMPLE_BAND_ROWS);
    const bands = Math.min(SAMPLE_BANDS, Math.floor(height / rows));
    const sample = new Uint8Array(bands * rows * width * 3);
    let to = 0;
    for (let band = 0; band < bands; band++) {
      const first = Math.floor(((band + 0.5) * height) / bands - rows / 2);
      const end = (first + rows) * width * 4;
      for (let from = first * width * 4; from < end; from += 4) {
        sample[to++] = rgbx[from];
        sample[to++] = rgbx[from + 1];
        sample[to++] = rgbx[from + 2];
      }
    }
    return zlib.deflateSync(sample, { level: 1 }).length / (bands * rows * width);
  }

  const photoLike = (rgbx: Uint8Array, width: number, height: number) => sampleBytesPerPixel(rgbx, width, height) >= PHOTO_BYTES_PER_PIXEL;

  // One gray byte per pixel, each row after `lead` zero bytes, or null at the first pixel with color.
  function grayRows(rgbx: Uint8Array, width: number, height: number, lead: number): Uint8Array | null {
    const pixels = words(rgbx, width * height);
    const rows = new Uint8Array((width + lead) * height);
    let from = 0;
    let to = 0;
    for (let y = 0; y < height; y++) {
      to += lead;
      for (let x = 0; x < width; x++) {
        const pixel = pixels[from++];
        if (((pixel ^ (pixel >>> 8)) & 0xffff) !== 0) return null;
        rows[to++] = pixel & 0xff;
      }
    }
    return rows;
  }

  function pngFile(width: number, height: number, colorType: 0 | 2, rows: Uint8Array): Uint8Array {
    const data = zlib.deflateSync(rows, { level: PNG_DEFLATE_LEVEL });
    const file = new Uint8Array(8 + 25 + 12 + data.length + 12);
    const view = new DataView(file.buffer);
    file.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    let at = 8;
    const chunk = (type: string, length: number, fill: (offset: number) => void) => {
      view.setUint32(at, length);
      for (let i = 0; i < 4; i++) file[at + 4 + i] = type.charCodeAt(i);
      fill(at + 8);
      view.setUint32(at + 8 + length, crc32(file, at + 4, at + 8 + length));
      at += 12 + length;
    };
    chunk("IHDR", 13, (offset) => {
      view.setUint32(offset, width);
      view.setUint32(offset + 4, height);
      file[offset + 8] = 8;
      file[offset + 9] = colorType;
    });
    chunk("IDAT", data.length, (offset) => file.set(data, offset));
    chunk("IEND", 0, () => {});
    return file;
  }

  function png(rgbx: Uint8Array, width: number, height: number): Uint8Array {
    const gray = grayRows(rgbx, width, height, 1);
    if (gray) return pngFile(width, height, 0, gray);
    const rows = new Uint8Array((width * 3 + 1) * height);
    let from = 0;
    let to = 0;
    for (let y = 0; y < height; y++) {
      to++;
      for (let x = 0; x < width; x++) {
        rows[to++] = rgbx[from];
        rows[to++] = rgbx[from + 1];
        rows[to++] = rgbx[from + 2];
        from += 4;
      }
    }
    return pngFile(width, height, 2, rows);
  }

  // Position of each coefficient, in row order, along the zigzag scan.
  const zigzag = new Uint8Array(64);
  for (let sum = 0, position = 0; sum < 15; sum++) {
    const low = Math.max(0, sum - 7);
    const high = Math.min(7, sum);
    for (let step = 0; step <= high - low; step++) {
      const row = sum % 2 === 1 ? low + step : high - step;
      zigzag[row * 8 + (sum - row)] = position++;
    }
  }

  const LUMA_QUANT = [16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
    18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99];
  // The first four rows; the rest are all 99.
  const CHROMA_QUANT = [17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99];
  const AAN = [1, 1.387039845, 1.306562965, 1.175875602, 1, 0.785694958, 0.5411961, 0.275899379];

  // The quantization table as the file stores it (zigzag order), and the factor that scales and
  // quantizes each DCT output in one multiplication.
  function quantization(base: number[]): { stored: Uint8Array; factors: Float32Array } {
    const scale = JPEG_QUALITY < 50 ? 5000 / JPEG_QUALITY : 200 - JPEG_QUALITY * 2;
    const stored = new Uint8Array(64);
    const factors = new Float32Array(64);
    for (let i = 0; i < 64; i++) {
      const value = Math.min(255, Math.max(1, Math.floor(((base[i] ?? 99) * scale + 50) / 100)));
      stored[zigzag[i]] = value;
      factors[i] = 1 / (value * AAN[i >> 3] * AAN[i & 7] * 8);
    }
    return { stored, factors };
  }
  const lumaQuant = quantization(LUMA_QUANT);
  const chromaQuant = quantization(CHROMA_QUANT);

  // The standard Huffman tables (ITU T.81 annex K.3): how many codes have each length from 1 to 16
  // bits, then the symbols in code order.
  const DC_LUMA = { counts: [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0], symbols: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] };
  const DC_CHROMA = { counts: [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0], symbols: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] };
  const AC_LUMA = {
    counts: [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d],
    symbols: [
      0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08,
      0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0, 0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
      0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59,
      0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
      0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6,
      0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
      0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa,
    ],
  };
  const AC_CHROMA = {
    counts: [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77],
    symbols: [
      0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71, 0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91,
      0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0, 0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26,
      0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58,
      0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87,
      0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4,
      0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda,
      0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa,
    ],
  };

  interface Huffman {
    counts: number[];
    symbols: number[];
    codes: Uint16Array;
    lengths: Uint8Array;
  }

  function huffman(table: { counts: number[]; symbols: number[] }): Huffman {
    const codes = new Uint16Array(256);
    const lengths = new Uint8Array(256);
    let code = 0;
    let next = 0;
    for (let length = 1; length <= 16; length++) {
      for (let i = 0; i < table.counts[length - 1]; i++) {
        const symbol = table.symbols[next++];
        codes[symbol] = code++;
        lengths[symbol] = length;
      }
      code <<= 1;
    }
    return { ...table, codes, lengths };
  }
  const dcLuma = huffman(DC_LUMA);
  const acLuma = huffman(AC_LUMA);
  const dcChroma = huffman(DC_CHROMA);
  const acChroma = huffman(AC_CHROMA);

  // One 8-point pass of the AAN forward DCT over block[at], block[at + step], ...
  function dct8(block: Float32Array, at: number, step: number): void {
    const d0 = block[at];
    const d1 = block[at + step];
    const d2 = block[at + step * 2];
    const d3 = block[at + step * 3];
    const d4 = block[at + step * 4];
    const d5 = block[at + step * 5];
    const d6 = block[at + step * 6];
    const d7 = block[at + step * 7];
    const s07 = d0 + d7;
    const m07 = d0 - d7;
    const s16 = d1 + d6;
    const m16 = d1 - d6;
    const s25 = d2 + d5;
    const m25 = d2 - d5;
    const s34 = d3 + d4;
    const m34 = d3 - d4;
    const e0 = s07 + s34;
    const e3 = s07 - s34;
    const e1 = s16 + s25;
    const e2 = s16 - s25;
    block[at] = e0 + e1;
    block[at + step * 4] = e0 - e1;
    const z1 = (e2 + e3) * 0.707106781;
    block[at + step * 2] = e3 + z1;
    block[at + step * 6] = e3 - z1;
    const o0 = m34 + m25;
    const o1 = m25 + m16;
    const o2 = m16 + m07;
    const z5 = (o0 - o2) * 0.382683433;
    const z2 = o0 * 0.5411961 + z5;
    const z4 = o2 * 1.306562965 + z5;
    const z3 = o1 * 0.707106781;
    const z11 = m07 + z3;
    const z13 = m07 - z3;
    block[at + step * 5] = z13 + z2;
    block[at + step * 3] = z13 - z2;
    block[at + step] = z11 + z4;
    block[at + step * 7] = z11 - z4;
  }

  function jpeg(rgbx: Uint8Array, width: number, height: number): Uint8Array {
    const gray = grayRows(rgbx, width, height, 0);
    let out = new Uint8Array(Math.max(4096, (width * height) >> 1));
    let at = 0;
    let bits = 0;
    let bitCount = 0;
    const reserve = (bytes: number) => {
      if (at + bytes <= out.length) return;
      const grown = new Uint8Array(Math.max(out.length * 2, at + bytes));
      grown.set(out.subarray(0, at));
      out = grown;
    };
    const put = (...bytes: number[]) => {
      reserve(bytes.length);
      for (const byte of bytes) out[at++] = byte;
    };
    const writeBits = (code: number, length: number) => {
      bitCount += length;
      bits |= code << (24 - bitCount);
      while (bitCount >= 8) {
        const byte = (bits >>> 16) & 0xff;
        out[at++] = byte;
        if (byte === 0xff) out[at++] = 0;
        bits <<= 8;
        bitCount -= 8;
      }
    };
    const coefficients = new Int32Array(64);
    // Transforms, quantizes and writes one block; returns its DC value for the next block's difference.
    const writeBlock = (block: Float32Array, factors: Float32Array, dc: Huffman, ac: Huffman, previous: number): number => {
      for (let row = 0; row < 64; row += 8) dct8(block, row, 1);
      for (let column = 0; column < 8; column++) dct8(block, column, 8);
      for (let i = 0; i < 64; i++) {
        const value = block[i] * factors[i];
        coefficients[zigzag[i]] = value < 0 ? Math.ceil(value - 0.5) : Math.floor(value + 0.5);
      }
      const writeValue = (table: Huffman, run: number, value: number) => {
        const magnitude = value < 0 ? -value : value;
        const size = 32 - Math.clz32(magnitude);
        const symbol = (run << 4) | size;
        writeBits(table.codes[symbol], table.lengths[symbol]);
        if (size > 0) writeBits((value < 0 ? value - 1 : value) & ((1 << size) - 1), size);
      };
      writeValue(dc, 0, coefficients[0] - previous);
      let last = 63;
      while (last > 0 && coefficients[last] === 0) last--;
      let run = 0;
      for (let i = 1; i <= last; i++) {
        const value = coefficients[i];
        if (value === 0) {
          run++;
          continue;
        }
        for (; run >= 16; run -= 16) writeBits(ac.codes[0xf0], ac.lengths[0xf0]);
        writeValue(ac, run, value);
        run = 0;
      }
      if (last < 63) writeBits(ac.codes[0], ac.lengths[0]);
      return coefficients[0];
    };

    put(0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0);
    const tables = gray ? [lumaQuant] : [lumaQuant, chromaQuant];
    tables.forEach((table, id) => put(0xff, 0xdb, 0, 67, id, ...table.stored));
    const components = gray ? [[1, 0x11, 0]] : [[1, 0x22, 0], [2, 0x11, 1], [3, 0x11, 1]];
    put(0xff, 0xc0, 0, 8 + components.length * 3, 8, height >> 8, height & 0xff, width >> 8, width & 0xff, components.length, ...components.flat());
    const huffmans = gray ? [[0x00, dcLuma], [0x10, acLuma]] as const : [[0x00, dcLuma], [0x10, acLuma], [0x01, dcChroma], [0x11, acChroma]] as const;
    for (const [id, table] of huffmans) put(0xff, 0xc4, 0, 19 + table.symbols.length, id, ...table.counts, ...table.symbols);
    put(0xff, 0xda, 0, 6 + components.length * 2, components.length, ...(gray ? [1, 0x00] : [1, 0x00, 2, 0x11, 3, 0x11]), 0, 63, 0);

    const block = new Float32Array(64);
    if (gray) {
      let dc = 0;
      for (let top = 0; top < height; top += 8) {
        for (let left = 0; left < width; left += 8) {
          for (let y = 0; y < 8; y++) {
            const row = Math.min(height - 1, top + y) * width;
            for (let x = 0; x < 8; x++) block[y * 8 + x] = gray[row + Math.min(width - 1, left + x)] - 128;
          }
          reserve(512);
          dc = writeBlock(block, lumaQuant.factors, dcLuma, acLuma, dc);
        }
      }
    } else {
      const luma = [new Float32Array(64), new Float32Array(64), new Float32Array(64), new Float32Array(64)];
      const blue = new Float32Array(64);
      const red = new Float32Array(64);
      let dcY = 0;
      let dcB = 0;
      let dcR = 0;
      for (let top = 0; top < height; top += 16) {
        for (let left = 0; left < width; left += 16) {
          blue.fill(0);
          red.fill(0);
          for (let y = 0; y < 16; y++) {
            const row = Math.min(height - 1, top + y) * width;
            for (let x = 0; x < 16; x++) {
              const pixel = (row + Math.min(width - 1, left + x)) * 4;
              const r = rgbx[pixel];
              const g = rgbx[pixel + 1];
              const b = rgbx[pixel + 2];
              luma[(y >> 3) * 2 + (x >> 3)][(y & 7) * 8 + (x & 7)] = 0.299 * r + 0.587 * g + 0.114 * b - 128;
              const chroma = (y >> 1) * 8 + (x >> 1);
              blue[chroma] += (-0.168736 * r - 0.331264 * g + 0.5 * b) * 0.25;
              red[chroma] += (0.5 * r - 0.418688 * g - 0.081312 * b) * 0.25;
            }
          }
          reserve(3072);
          for (const part of luma) dcY = writeBlock(part, lumaQuant.factors, dcLuma, acLuma, dcY);
          dcB = writeBlock(blue, chromaQuant.factors, dcChroma, acChroma, dcB);
          dcR = writeBlock(red, chromaQuant.factors, dcChroma, acChroma, dcR);
        }
      }
    }
    reserve(8);
    if (bitCount > 0) writeBits(0x7f, 7);
    put(0xff, 0xd9);
    return out.slice(0, at);
  }

  return {
    png,
    jpeg,
    photoLike,
    encode: (rgbx, width, height, format) =>
      format === "auto" && photoLike(rgbx, width, height)
        ? { format: "jpeg", data: jpeg(rgbx, width, height) }
        : { format: "png", data: png(rgbx, width, height) },
  };
}
