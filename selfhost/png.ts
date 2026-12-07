/** A small PNG reader for share images on the server: 8/16-bit, every colour type, no interlace. */
import { inflateSync } from 'node:zlib';

const MAX_PIXELS = 64 * 1024 * 1024;

export function decodePng(png: Uint8Array): { rgba: Uint8Array; width: number; height: number } {
  const buf = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG 图片');
  let pos = 8, width = 0, height = 0, depth = 0, type = 0, interlace = 0;
  let palette: Buffer | null = null, alpha: Buffer | null = null;
  const parts: Buffer[] = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos), name = buf.toString('ascii', pos + 4, pos + 8), body = buf.subarray(pos + 8, pos + 8 + len);
    if (name === 'IHDR') { width = body.readUInt32BE(0); height = body.readUInt32BE(4); depth = body[8]!; type = body[9]!; interlace = body[12]!; }
    else if (name === 'PLTE') palette = body;
    else if (name === 'tRNS') alpha = body;
    else if (name === 'IDAT') parts.push(body);
    else if (name === 'IEND') break;
    pos += 12 + len;
  }
  if (!width || !height || width * height > MAX_PIXELS) throw new Error('图片尺寸无效或过大');
  if (interlace) throw new Error('不支持隔行扫描 PNG，请在网页上传');
  if (depth !== 8 && depth !== 16 && !(type === 3 && depth <= 8) && !(type === 0 && depth < 8)) throw new Error('不支持的 PNG 位深');
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[type];
  if (!channels) throw new Error('不支持的 PNG 颜色类型');
  const bitsPerPixel = channels * depth, bpp = Math.max(1, bitsPerPixel >> 3), stride = Math.ceil(width * bitsPerPixel / 8);
  const raw = inflateSync(Buffer.concat(parts));
  if (raw.length < height * (stride + 1)) throw new Error('PNG 数据不完整');
  const rows = Buffer.alloc(height * stride);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!, line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = rows.subarray(y * stride, (y + 1) * stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? out[i - bpp]! : 0, b = prev[i]!, c = i >= bpp ? prev[i - bpp]! : 0;
      let v = line[i]!;
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      out[i] = v & 255;
    }
    prev = out;
  }
  const rgba = new Uint8Array(width * height * 4);
  const sample = (y: number, i: number): number => {
    // Channel `i` of a pixel-indexed sample, scaled to 8 bits.
    if (depth === 16) return rows[y * stride + i * 2]!;
    if (depth === 8) return rows[y * stride + i]!;
    const per = 8 / depth, byte = rows[y * stride + Math.floor(i / per)]!, shift = 8 - depth * (i % per + 1);
    const v = (byte >> shift) & ((1 << depth) - 1);
    return type === 3 ? v : Math.round(v * 255 / ((1 << depth) - 1));
  };
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const o = (y * width + x) * 4;
    if (type === 3) {
      const idx = sample(y, x);
      rgba[o] = palette?.[idx * 3] ?? 0; rgba[o + 1] = palette?.[idx * 3 + 1] ?? 0; rgba[o + 2] = palette?.[idx * 3 + 2] ?? 0; rgba[o + 3] = alpha?.[idx] ?? 255;
    } else if (type === 0 || type === 4) {
      const g = sample(y, x * channels);
      rgba[o] = rgba[o + 1] = rgba[o + 2] = g; rgba[o + 3] = type === 4 ? sample(y, x * channels + 1) : 255;
    } else {
      rgba[o] = sample(y, x * channels); rgba[o + 1] = sample(y, x * channels + 1); rgba[o + 2] = sample(y, x * channels + 2);
      rgba[o + 3] = type === 6 ? sample(y, x * channels + 3) : 255;
    }
  }
  return { rgba, width, height };
}
