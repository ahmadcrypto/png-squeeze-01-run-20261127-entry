// png-squeeze entry: squeeze a 1280x720 RGBA screenshot into the smallest lossless PNG.
//
// Approach (all original code in this file, built from the contest kit's published
// PNG rules): decode the input, reduce the colour type (palette when the image holds
// at most 256 colours, grey / grey+alpha when every pixel is grey, RGB when every
// pixel is opaque, RGBA otherwise, with the single-transparent-value tRNS key when
// one applies), then choose the filters per row. Filter choice is screened by
// zlib level 6 over the candidates {fixed 0..4, minimum-sum, fewest-distinct-pairs}
// (one fused pass computes all five trial rows per image row), and the best one or
// two candidates are re-compressed at level 9 under several zlib settings, keeping
// the smallest file. Everything is deterministic: no clock, no randomness, no I/O
// outside $MAKEFUN_INPUT_DIR / $MAKEFUN_OUTPUT_DIR.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------------------
// PNG codec (bit depth 8, non-interlaced, colour types 0/2/3/4/6 only; chunks
// IHDR, PLTE, tRNS, IDAT, IEND only) — the exact format the checker reads.
// ---------------------------------------------------------------------------

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const CHUNK_TYPES = ['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'];

const CRC_TABLE: Int32Array = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunkBytes(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    out.set(chunkBytes(type, data), at);
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

type DecodeResult =
  | { ok: true; width: number; height: number; rgba: Uint8Array }
  | { ok: false; why: string };

function decodePng(bytes: Uint8Array): DecodeResult {
  const fail = (why: string): DecodeResult => ({ ok: false, why });
  if (bytes.length < SIGNATURE.length || SIGNATURE.some((b, i) => bytes[i] !== b)) {
    return fail('it does not start with the PNG signature');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let idatDone = false;
  let ended = false;
  while (at < bytes.length) {
    if (ended) return fail('it holds bytes after IEND');
    if (at + 12 > bytes.length) return fail('a chunk is cut short');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) return fail('a chunk claims bytes the file does not hold');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (!/^[A-Za-z]{4}$/.test(type)) return fail('a chunk has no chunk type');
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) return fail(`the ${type} chunk fails its CRC`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (!CHUNK_TYPES.includes(type)) return fail(`it holds a ${type} chunk`);
    if (colourType === -1 && type !== 'IHDR') return fail('its first chunk is not IHDR');
    if (type !== 'IDAT' && idat.length > 0) idatDone = true;
    if (type === 'IHDR') {
      if (colourType !== -1) return fail('it holds IHDR twice');
      if (len !== 13) return fail('its IHDR is not 13 bytes');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (width === 0 || height === 0) return fail('its width or height is 0');
      if (data[8] !== 8) return fail('its bit depth is not 8');
      colourType = data[9];
      if (!Object.hasOwn(CHANNELS, colourType)) return fail('its colour type is not 0, 2, 3, 4 or 6');
      if (data[10] !== 0 || data[11] !== 0) return fail('its compression or filter method is not 0');
      if (data[12] !== 0) return fail('it is interlaced');
    } else if (type === 'PLTE') {
      if (palette !== null) return fail('it holds PLTE twice');
      if (colourType !== 3) return fail('it holds PLTE with a colour type other than 3');
      if (idat.length > 0) return fail('its PLTE follows IDAT');
      if (len === 0 || len % 3 !== 0 || len > 768) return fail('its PLTE is not 1 to 256 entries');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null) return fail('it holds tRNS twice');
      if (idat.length > 0) return fail('its tRNS follows IDAT');
      if (colourType === 3) {
        if (palette === null) return fail('its tRNS comes before PLTE');
        if (len > palette.length / 3) return fail('its tRNS holds more entries than its palette');
      } else if (colourType === 0 || colourType === 2) {
        if (len !== (colourType === 0 ? 2 : 6)) return fail('its tRNS is the wrong size');
        for (let i = 0; i < len; i += 2) if (data[i] !== 0) return fail('its tRNS names a sample over 255');
      } else return fail('it holds tRNS with a colour type that takes none');
      trns = data;
    } else if (type === 'IDAT') {
      if (idatDone) return fail('its IDAT chunks are not in a row');
      if (colourType === 3 && palette === null) return fail('its IDAT comes before PLTE');
      idat.push(data);
    } else {
      if (len !== 0) return fail('its IEND is not empty');
      ended = true;
    }
  }
  if (!ended) return fail('it has no IEND');
  if (idat.length === 0) return fail('it has no IDAT');
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw: Buffer;
  try {
    raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch (err) {
    return fail(`its IDAT data is not one whole zlib stream (${String((err as Error).message).split('\n')[0]})`);
  }
  if (raw.length !== expected) return fail(`its IDAT data inflates to ${raw.length} bytes, not ${expected}`);
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) return fail(`row ${y} has filter type ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = (palette as Uint8Array).length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = (palette as Uint8Array)[e * 3];
      lut[e * 4 + 1] = (palette as Uint8Array)[e * 3 + 1];
      lut[e * 4 + 2] = (palette as Uint8Array)[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) return fail(`pixel ${i} names palette entry ${e} of ${entries}`);
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { ok: true, width, height, rgba };
}

// ---------------------------------------------------------------------------
// Colour-type reduction.
// ---------------------------------------------------------------------------

interface Colour {
  rgba: [number, number, number, number];
  word: number;
  count: number;
}

function wordsOf(rgba: Uint8Array): Uint32Array {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours: Colour[] | null = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]] as [number, number, number, number], word: c, count: counts.get(c) as number };
      });
  return { opaque, grey, colours };
}

// The one fully transparent value (grey or RGB) the image may key by tRNS
// instead of an alpha channel: every pixel opaque or that exact value at
// alpha 0, and no opaque pixel of the same value. Null when there is none.
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function paletteOrder(colours: Colour[], order: string): Colour[] {
  const lum = (c: Colour): number => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(
  rgba: Uint8Array,
  colours: Colour[],
  order: string,
): { plte: Uint8Array; trns: Uint8Array | null; indices: Uint8Array } {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]) as number;
  return { plte, trns, indices };
}

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  // Filter choices screened for this form: fixed types, 'minsum', 'pairs'.
  filters: (number | string)[];
}

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0]],
      ['luminance', [0, 'minsum']],
    ] as [string, (number | string)[]][]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct] as number;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 3, 4, 'minsum', 'pairs'] });
  return forms;
}

function chunkOverhead(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// ---------------------------------------------------------------------------
// Filters. One fused pass per row computes all five trial rows, the
// minimum-sum winner and the fewest-distinct-pairs winner, and writes the
// filtered data for every screened choice into its own buffer.
// ---------------------------------------------------------------------------

interface FilteredChoice {
  choice: number | string;
  data: Uint8Array;
}

// The fewest-distinct-pairs cost state: one seen-set per filter. The five
// filters' evaluations must not share a set: a pair one filter marks would
// clobber another filter's mark and be counted as new again. Each filter has
// its own stamp counter, one stamp per row.
const PAIR_SEEN: Uint32Array[] = [];
for (let t = 0; t < 5; t++) PAIR_SEEN.push(new Uint32Array(65536));
const PAIR_STAMPS = [0, 0, 0, 0, 0];

function fusedFiltered(samples: Uint8Array, width: number, height: number, bpp: number, choices: (number | string)[]): FilteredChoice[] {
  const stride = width * bpp;
  const outs = choices.map((choice) => ({ choice, data: new Uint8Array(height * (stride + 1)) }));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    // Compute all five trial rows and both heuristic costs in one pass.
    let minsumBest = Infinity;
    let minsumType = 0;
    let pairsBest = Infinity;
    let pairsType = 0;
    const sums = [0, 0, 0, 0, 0];
    const pairCounts = [0, 0, 0, 0, 0];
    const stamps = [++PAIR_STAMPS[0], ++PAIR_STAMPS[1], ++PAIR_STAMPS[2], ++PAIR_STAMPS[3], ++PAIR_STAMPS[4]];
    for (let i = 0; i < stride; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev === null ? 0 : prev[i];
      const upLeft = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      const v = cur[i];
      const r0 = v;
      const r1 = (v - left) & 0xff;
      const r2 = (v - up) & 0xff;
      const r3 = (v - ((left + up) >> 1)) & 0xff;
      const r4 = (v - paeth(left, up, upLeft)) & 0xff;
      trial[0][i] = r0;
      trial[1][i] = r1;
      trial[2][i] = r2;
      trial[3][i] = r3;
      trial[4][i] = r4;
      sums[0] += r0 < 128 ? r0 : 256 - r0;
      sums[1] += r1 < 128 ? r1 : 256 - r1;
      sums[2] += r2 < 128 ? r2 : 256 - r2;
      sums[3] += r3 < 128 ? r3 : 256 - r3;
      sums[4] += r4 < 128 ? r4 : 256 - r4;
      if (i > 0) {
        const p0 = (trial[0][i - 1] << 8) | r0;
        const p1 = (trial[1][i - 1] << 8) | r1;
        const p2 = (trial[2][i - 1] << 8) | r2;
        const p3 = (trial[3][i - 1] << 8) | r3;
        const p4 = (trial[4][i - 1] << 8) | r4;
        if (PAIR_SEEN[0][p0] !== stamps[0]) {
          PAIR_SEEN[0][p0] = stamps[0];
          pairCounts[0]++;
        }
        if (PAIR_SEEN[1][p1] !== stamps[1]) {
          PAIR_SEEN[1][p1] = stamps[1];
          pairCounts[1]++;
        }
        if (PAIR_SEEN[2][p2] !== stamps[2]) {
          PAIR_SEEN[2][p2] = stamps[2];
          pairCounts[2]++;
        }
        if (PAIR_SEEN[3][p3] !== stamps[3]) {
          PAIR_SEEN[3][p3] = stamps[3];
          pairCounts[3]++;
        }
        if (PAIR_SEEN[4][p4] !== stamps[4]) {
          PAIR_SEEN[4][p4] = stamps[4];
          pairCounts[4]++;
        }
      }
    }
    for (let t = 0; t < 5; t++) {
      if (sums[t] < minsumBest) {
        minsumBest = sums[t];
        minsumType = t;
      }
      if (pairCounts[t] < pairsBest) {
        pairsBest = pairCounts[t];
        pairsType = t;
      }
    }
    for (const out of outs) {
      const c = out.choice;
      let t: number;
      if (typeof c === 'number') t = c;
      else if (c === 'minsum') t = minsumType;
      else t = pairsType;
      out.data[at] = t;
      out.data.set(trial[t], at + 1);
    }
  }
  return outs;
}

// ---------------------------------------------------------------------------
// Screening and final compression.
// ---------------------------------------------------------------------------

const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
// Finalists are re-compressed under these settings; the smallest file wins.
const FINAL_SETTINGS = [
  { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
  { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
];

function pngOfForm(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

function compressOne(rgba: Uint8Array, width: number, height: number): Uint8Array {
  // Screen every form's filter choices at level 6; keep the best two
  // (form, choice, filtered data) by total file size.
  let best: { form: Form; data: Uint8Array; bytes: number } | null = null;
  let second: { form: Form; data: Uint8Array; bytes: number } | null = null;
  const consider = (form: Form, data: Uint8Array): void => {
    const zlib = deflateSync(data, SCREEN);
    const bytes = zlib.length + chunkOverhead(form);
    if (best === null || bytes < best.bytes) {
      second = best;
      best = { form, data, bytes };
    } else if (second === null || bytes < second.bytes) {
      second = { form, data, bytes };
    }
  };
  for (const form of formsOf(rgba)) {
    for (const out of fusedFiltered(form.samples, width, height, form.bpp, form.filters)) {
      consider(form, out.data);
    }
  }
  // Re-compress the finalists under the final settings; the smallest file wins.
  const finalists = second !== null && second !== best ? [best as { form: Form; data: Uint8Array; bytes: number }, second] : [best as { form: Form; data: Uint8Array; bytes: number }];
  let winner: Uint8Array | null = null;
  let winnerBytes = Infinity;
  for (const cand of finalists) {
    for (const settings of FINAL_SETTINGS) {
      const zlib = deflateSync(cand.data, settings);
      const total = zlib.length + chunkOverhead(cand.form) + 57;
      if (total < winnerBytes) {
        winnerBytes = total;
        winner = pngOfForm(width, height, cand.form, new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length));
      }
    }
  }
  return winner as Uint8Array;
}

// ---------------------------------------------------------------------------
// Entry point.
// ---------------------------------------------------------------------------

for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), compressOne(image.rgba, image.width, image.height));
}
