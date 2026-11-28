// Squeeze — a lossless PNG recompressor (original code, written for this bounty).
//
// Reads each screenshot PNG under the input directory, re-encodes it losslessly
// as a smaller valid PNG, and writes it to the output directory. Strategy:
//   * decode to RGBA, analyse colour count / grey / alpha;
//   * try colour forms: RGBA, RGB (+ tRNS key), grey, grey+alpha, palette
//     (by count, by luminance, by greedy nearest-neighbour order) (+ tRNS);
//   * try filter choices per form: fixed filters 0 and 4, and the adaptive
//     minsum, pairs and brute-force heuristics;
//   * screen every (form, filter) with one zlib level-6 run, keep the best;
//   * finish the best candidates with zlib level 9 (memLevel 8, default and
//     filtered strategies) and with block-split streams (a fresh Huffman
//     table every N rows, joined with Z_SYNC_FLUSH), keep the smallest;
//   * verify the output by decoding it and comparing every pixel; fall back
//     to the untouched input bytes if anything ever mismatches.
// Deterministic: no clock, no randomness, no environment input affects the
// output bytes. Only Node built-ins are used.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inflateSync, deflateSync, createDeflateRaw, constants } from 'node:zlib';

// ---------------------------------------------------------------- CRC32
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------- PNG decode
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Decode an 8-bit, non-interlaced PNG of colour type 0/2/3/4/6 to RGBA.
function decodePng(buf) {
  if (buf[0] !== 0x89 || buf[1] !== 0x50) throw new Error('not a PNG');
  let off = 8;
  let width = 0, height = 0, bitDepth = 0, colourType = 0, interlace = 0;
  let plte = null, trns = null;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colourType = data[9]; interlace = data[12];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error('unsupported PNG (bitDepth/interlace)');
  const channels = colourType === 0 ? 1 : colourType === 2 ? 3 : colourType === 3 ? 1 : colourType === 4 ? 2 : colourType === 6 ? 4 : 0;
  if (!channels) throw new Error('unsupported colour type ' + colourType);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[p++];
    const row = raw.subarray(p, p + stride);
    p += stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? row[i - channels] : 0;
      const b = prev[i];
      const c = i >= channels ? prev[i - channels] : 0;
      let v = row[i];
      if (filter === 1) v = (v + a) & 255;
      else if (filter === 2) v = (v + b) & 255;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (filter === 4) v = (v + paeth(a, b, c)) & 255;
      else if (filter !== 0) throw new Error('bad filter ' + filter);
      row[i] = v;
    }
    prev.set(row);
    let d = y * width * 4;
    for (let x = 0; x < width; x++) {
      const s = x * channels;
      if (colourType === 6) {
        rgba[d] = row[s]; rgba[d + 1] = row[s + 1]; rgba[d + 2] = row[s + 2]; rgba[d + 3] = row[s + 3];
      } else if (colourType === 2) {
        rgba[d] = row[s]; rgba[d + 1] = row[s + 1]; rgba[d + 2] = row[s + 2]; rgba[d + 3] = 255;
      } else if (colourType === 0) {
        const g = row[s];
        rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g;
        rgba[d + 3] = (trns && trns.length >= 2 && g === trns.readUInt16BE(0)) ? 0 : 255;
      } else if (colourType === 4) {
        const g = row[s];
        rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = row[s + 1];
      } else if (colourType === 3) {
        const idx = row[s];
        rgba[d] = plte[idx * 3]; rgba[d + 1] = plte[idx * 3 + 1]; rgba[d + 2] = plte[idx * 3 + 2];
        rgba[d + 3] = (trns && idx < trns.length) ? trns[idx] : 255;
      }
      d += 4;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- analyse
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let colours = new Map();
  let grey = true, opaque = true, semi = false;
  let transKey = -1, transKeyUnique = true;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d], g = rgba[d + 1], b = rgba[d + 2], a = rgba[d + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) {
      opaque = false;
      if (a === 0) {
        const key = (r << 16) | (g << 8) | b;
        if (transKey === -1) transKey = key;
        else if (transKey !== key) transKeyUnique = false;
      } else {
        semi = true;
      }
    }
    if (colours) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      colours.set(key, (colours.get(key) ?? 0) + 1);
      // More than 256 colours: no palette form. Stop counting (do NOT clear
      // and recount — that would leave a truncated, wrong palette).
      if (colours.size > 256) colours = null;
    }
  }
  return { colours, grey, opaque, semi, transKey, transKeyUnique };
}

// ---------------------------------------------------------------- filters
function filterRow(type, row, prev, bpp, out) {
  // out is stride+1 bytes; out[0] = filter type, out[1..] = filtered row.
  out[0] = type;
  const n = row.length;
  if (type === 0) {
    out.set(row, 1);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i + 1] = (row[i] - (i >= bpp ? row[i - bpp] : 0)) & 255;
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i + 1] = (row[i] - prev[i]) & 255;
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      out[i + 1] = (row[i] - ((a + prev[i]) >> 1)) & 255;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      out[i + 1] = (row[i] - paeth(a, b, c)) & 255;
    }
  }
  return out;
}

// Filter a whole image's samples with one choice. choice is a fixed filter
// (0..4) or 'minsum' | 'pairs' | 'brute'. Returns the filtered byte stream
// (one filter byte per row, then the filtered row).
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const out = new Uint8Array(height * (stride + 1));
  const prev = new Uint8Array(stride);
  const row = new Uint8Array(stride);
  const trials = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride + 1));
  const seen = new Set();
  let pairsBest = -1, pairsCount = Infinity;
  if (choice === 'pairs') {
    // Fewest distinct adjacent byte pairs over the whole image wins.
    for (let t = 0; t < 5; t++) {
      prev.fill(0);
      seen.clear();
      for (let y = 0; y < height; y++) {
        row.set(samples.subarray(y * stride, (y + 1) * stride));
        filterRow(t, row, prev, bpp, trials[t]);
        const f = trials[t];
        for (let i = 1; i < f.length - 1; i++) seen.add((f[i] << 8) | f[i + 1]);
        prev.set(row);
      }
      if (seen.size < pairsCount) { pairsCount = seen.size; pairsBest = t; }
    }
    choice = pairsBest;
  }
  prev.fill(0);
  for (let y = 0; y < height; y++) {
    row.set(samples.subarray(y * stride, (y + 1) * stride));
    const o = out.subarray(y * (stride + 1), (y + 1) * (stride + 1));
    let t = choice;
    if (choice === 'minsum') {
      let best = Infinity;
      for (let f = 0; f < 5; f++) {
        filterRow(f, row, prev, bpp, trials[f]);
        let s = 0;
        for (let i = 1; i <= stride; i++) { const v = trials[f][i]; s += v < 128 ? v : 256 - v; }
        if (s < best) { best = s; t = f; }
      }
    } else if (choice === 'brute') {
      let best = Infinity;
      const before = out.subarray(Math.max(0, y * (stride + 1) - 32768), y * (stride + 1));
      for (let f = 0; f < 5; f++) {
        filterRow(f, row, prev, bpp, trials[f]);
        const z = deflateSync(trials[f], { level: 4, dictionary: before });
        if (z.length < best) { best = z.length; t = f; }
      }
    }
    filterRow(t, row, prev, bpp, o);
    prev.set(row);
  }
  return out;
}

// ---------------------------------------------------------------- forms
function paletteForm(rgba, colours, order) {
  // order: 'count' | 'luminance' | 'nearest'
  const cols = [...colours.entries()].map(([key, count]) => ({
    r: (key >>> 24) & 255, g: (key >>> 16) & 255, b: (key >>> 8) & 255, a: key & 255, count,
  }));
  let ordered;
  if (order === 'luminance') {
    ordered = cols.sort((x, y) => (0.2126 * x.r + 0.7152 * x.g + 0.0722 * x.b) - (0.2126 * y.r + 0.7152 * y.g + 0.0722 * y.b));
  } else if (order === 'nearest') {
    const trans = cols.filter((c) => c.a !== 255).sort((x, y) => x.a - y.a);
    const opaq = cols.filter((c) => c.a === 255).sort((x, y) => y.count - x.count);
    ordered = [...trans];
    const rest = [...opaq];
    if (rest.length) {
      let cur = rest.shift();
      ordered.push(cur);
      while (rest.length) {
        let bi = 0, bd = Infinity;
        for (let i = 0; i < rest.length; i++) {
          const c = rest[i];
          const d = (c.r - cur.r) ** 2 + (c.g - cur.g) ** 2 + (c.b - cur.b) ** 2;
          if (d < bd) { bd = d; bi = i; }
        }
        cur = rest.splice(bi, 1)[0];
        ordered.push(cur);
      }
    }
  } else {
    ordered = cols.sort((x, y) => y.count - x.count);
  }
  const index = new Map(ordered.map((c, i) => [((c.r << 24) | (c.g << 16) | (c.b << 8) | c.a) >>> 0, i]));
  const plte = new Uint8Array(ordered.length * 3);
  let transparent = 0;
  ordered.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(ordered.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    const idx = index.get(key);
    if (idx === undefined) throw new Error('paletteForm: colour missing from palette');
    indices[i] = idx;
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns, order };
}

function formsOf(rgba, a) {
  const n = rgba.length >>> 2;
  const forms = [];
  if (a.grey) {
    // Grey samples, one byte per pixel.
    const grey = new Uint8Array(n);
    for (let i = 0, d = 0; i < n; i++, d += 4) grey[i] = rgba[d];
    if (a.opaque) {
      forms.push({ colourType: 0, bpp: 1, samples: grey, trns: null, order: 'channels' });
    } else if (!a.semi && a.transKeyUnique && a.transKey !== -1) {
      // One fully-transparent grey value: tRNS key.
      const trns = new Uint8Array(2);
      trns.writeUInt16BE((a.transKey >> 16) & 255);
      forms.push({ colourType: 0, bpp: 1, samples: grey, trns, order: 'channels' });
    } else {
      // Grey + alpha.
      const ga = new Uint8Array(n * 2);
      for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 2) { ga[s] = rgba[d]; ga[s + 1] = rgba[d + 3]; }
      forms.push({ colourType: 4, bpp: 2, samples: ga, trns: null, order: 'channels' });
    }
  }
  if (a.opaque) {
    if (!a.grey) {
      const rgb = new Uint8Array(n * 3);
      for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 3) { rgb[s] = rgba[d]; rgb[s + 1] = rgba[d + 1]; rgb[s + 2] = rgba[d + 2]; }
      forms.push({ colourType: 2, bpp: 3, samples: rgb, trns: null, order: 'channels' });
    }
  } else if (!a.semi && a.transKeyUnique && a.transKey !== -1 && !a.grey) {
    // One fully-transparent colour: RGB + tRNS key.
    const rgb = new Uint8Array(n * 3);
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 3) { rgb[s] = rgba[d]; rgb[s + 1] = rgba[d + 1]; rgb[s + 2] = rgba[d + 2]; }
    const trns = new Uint8Array(6);
    trns.writeUInt16BE((a.transKey >> 16) & 255, 0);
    trns.writeUInt16BE((a.transKey >> 8) & 255, 2);
    trns.writeUInt16BE(a.transKey & 255, 4);
    forms.push({ colourType: 2, bpp: 3, samples: rgb, trns, order: 'channels' });
  }
  if (!a.opaque || a.semi) {
    forms.push({ colourType: 6, bpp: 4, samples: rgba, trns: null, order: 'channels' });
  }
  if (a.colours) {
    forms.push(paletteForm(rgba, a.colours, 'count'));
    forms.push(paletteForm(rgba, a.colours, 'luminance'));
    forms.push(paletteForm(rgba, a.colours, 'nearest'));
  }
  return forms;
}

// ---------------------------------------------------------------- PNG assembly
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function pngOfForm(width, height, form, zlibStream) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = form.colourType;
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0; // compression, filter, interlace
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)];
  if (form.colourType === 3) parts.push(chunk('PLTE', form.plte));
  if (form.trns) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', zlibStream));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

function chunkOverhead(form) {
  let o = 8 + 25 + 12 + 12; // signature + IHDR + IDAT header + IEND
  if (form.colourType === 3) o += 12 + form.plte.length;
  if (form.trns) o += 12 + form.trns.length;
  return o;
}

// ---------------------------------------------------------------- screen
const CHANNEL_FILTERS = [0, 4, 'minsum', 'pairs', 'brute'];
const PALETTE_FILTERS = [0, 'minsum'];

function screen(rgba, width, height, a) {
  const forms = formsOf(rgba, a);
  const ranked = [];
  for (const form of forms) {
    const choices = form.colourType === 3 ? PALETTE_FILTERS : CHANNEL_FILTERS;
    for (const choice of choices) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const z = deflateSync(data, { level: 6, memLevel: 8 });
      ranked.push({ form, choice, data, bytes: z.length + chunkOverhead(form) });
    }
  }
  ranked.sort((x, y) => x.bytes - y.bytes);
  return ranked;
}

// ---------------------------------------------------------------- finish
function adler32(d) {
  let a1 = 1, a2 = 0;
  for (let i = 0; i < d.length; i++) { a1 = (a1 + d[i]) % 65521; a2 = (a2 + a1) % 65521; }
  const b = Buffer.alloc(4);
  b.writeUInt32BE(((a2 << 16) | a1) >>> 0);
  return b;
}

// One raw deflate stream over the filtered data, with a Z_SYNC_FLUSH every
// rowsPerBlock rows so each block gets a fresh Huffman table, wrapped as a
// zlib stream (0x78 0xDA header + adler32 trailer).
function deflateBlocked(data, stride, rows, rowsPerBlock, strategy) {
  return new Promise((resolve, reject) => {
    const def = createDeflateRaw({ level: 9, memLevel: 8, strategy });
    const chunks = [];
    def.on('data', (c) => chunks.push(c));
    def.on('error', reject);
    def.on('end', () => resolve(Buffer.concat([Buffer.from([0x78, 0xda]), Buffer.concat(chunks), adler32(data)])));
    const rowBytes = stride + 1;
    let y = 0;
    function next() {
      if (y >= rows) { def.end(); return; }
      const n = Math.min(rowsPerBlock, rows - y);
      const part = data.subarray(y * rowBytes, (y + n) * rowBytes);
      y += n;
      const last = y >= rows;
      def.write(part, () => {
        if (last) { def.end(); return; }
        def.flush(constants.Z_SYNC_FLUSH, next);
      });
    }
    next();
  });
}

async function finish(ranked, width, height) {
  // Single-stream trials on the top two screened candidates.
  let best = null;
  for (const cand of ranked.slice(0, 2)) {
    for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
      const z = deflateSync(cand.data, { level: 9, memLevel: 8, strategy });
      const bytes = z.length + chunkOverhead(cand.form);
      if (best === null || bytes < best.bytes) {
        best = { form: cand.form, data: cand.data, stream: z, bytes, strategy };
      }
    }
  }
  // Block-split trials on the best candidate's data.
  const stride = width * best.form.bpp;
  for (const [rpb, strategy] of [[45, constants.Z_DEFAULT_STRATEGY], [90, constants.Z_DEFAULT_STRATEGY], [240, constants.Z_DEFAULT_STRATEGY], [60, constants.Z_FILTERED]]) {
    const z = await deflateBlocked(best.data, stride, height, rpb, strategy);
    const bytes = z.length + chunkOverhead(best.form);
    if (bytes < best.bytes) best = { form: best.form, data: best.data, stream: z, bytes, strategy };
  }
  return best;
}

// ---------------------------------------------------------------- main
async function squeezeOne(id, inputDir, outputDir) {
  const inPath = join(inputDir, id, 'image.png');
  const inputBytes = readFileSync(inPath);
  const img = decodePng(inputBytes);
  const a = analyse(img.rgba);
  const ranked = screen(img.rgba, img.width, img.height, a);
  const best = await finish(ranked, img.width, img.height);
  let out = pngOfForm(img.width, img.height, best.form, best.stream);
  // Verify losslessness by decoding what we just built; fall back to the
  // untouched input bytes (a valid, answered output) on any mismatch.
  try {
    const back = decodePng(out);
    if (back.width !== img.width || back.height !== img.height ||
        Buffer.compare(Buffer.from(back.rgba), Buffer.from(img.rgba)) !== 0) {
      out = inputBytes;
    }
  } catch {
    out = inputBytes;
  }
  const dir = join(outputDir, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'image.png'), out);
  return { id, inputBytes: inputBytes.length, outputBytes: out.length };
}

async function main() {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const ids = readdirSync(inputDir).sort();
  for (const id of ids) {
    const r = await squeezeOne(id, inputDir, outputDir);
    console.log(`${r.id}: ${r.inputBytes} -> ${r.outputBytes} bytes`);
  }
}

export { decodePng, analyse, filtered, formsOf, screen, finish, pngOfForm, squeezeOne };

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
