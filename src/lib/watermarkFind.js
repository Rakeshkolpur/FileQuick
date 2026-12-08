/**
 * Finding a watermark on a photo, for Remove Watermark.
 *
 *  - findTextMarks(): text watermarks ("© Studio", "SAMPLE", a website) found
 *    with OCR — twice: on the photo as it is, and on a "faint text" version
 *    (local contrast boosted) so semi-transparent text that blends into the
 *    picture is found too. Each word becomes a mask of its strokes only, not
 *    a whole box, so as little real picture as possible gets repainted.
 *  - magicSelect(): click a logo/mark → everything of that colour connected
 *    to the click, plus the same colour close around it (the separate letters
 *    of a word), like a magic wand.
 *
 * Masks are canvases the size of the photo: opaque white = remove.
 */
import { ocrLines } from './ocr';

const OCR_EDGE = 1600; // OCR on at most this many px on the long side

function scaled(src, maxEdge) {
  const w = src.naturalWidth || src.width;
  const h = src.naturalHeight || src.height;
  const k = Math.min(1, maxEdge / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * k));
  c.height = Math.max(1, Math.round(h * k));
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, c.width, c.height);
  return { canvas: c, k };
}

/** Contrast boosted around the mean: faint, semi-transparent text stands out. */
function boosted(canvas) {
  const c = document.createElement('canvas');
  c.width = canvas.width;
  c.height = canvas.height;
  const ctx = c.getContext('2d');
  ctx.drawImage(canvas, 0, 0);
  const id = ctx.getImageData(0, 0, c.width, c.height);
  const d = id.data;
  let sum = 0;
  for (let i = 0; i < d.length; i += 4) sum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
  const mean = sum / (d.length / 4);
  for (let i = 0; i < d.length; i += 4) {
    const l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    const v = Math.max(0, Math.min(255, (l - mean) * 2.5 + 128));
    d[i] = v;
    d[i + 1] = v;
    d[i + 2] = v;
  }
  ctx.putImageData(id, 0, 0);
  return c;
}

const overlap = (a, b) => {
  const x0 = Math.max(a.x0, b.x0);
  const y0 = Math.max(a.y0, b.y0);
  const x1 = Math.min(a.x1, b.x1);
  const y1 = Math.min(a.y1, b.y1);
  if (x1 <= x0 || y1 <= y0) return 0;
  const area = (r) => (r.x1 - r.x0) * (r.y1 - r.y0);
  return ((x1 - x0) * (y1 - y0)) / Math.min(area(a), area(b));
};

const alnumCount = (t) => ((t || '').match(/[A-Za-z0-9]/g) || []).length;
const looksLikeWord = (t) => {
  const s = (t || '').trim();
  const n = alnumCount(s);
  return n >= 2 && n / s.length >= 0.6;
};
const isSymbol = (t) => /^[([]?[cC©®™][)\]]?$|^[©®™@#]$/.test((t || '').trim());

/**
 * Text watermarks on a photo. OCR runs on the photo at two sizes (small
 * credits need detail; big "SAMPLE" / "PREVIEW" stamps are only read when the
 * letters are small enough) plus a contrast-boosted copy for faint text.
 * @returns {Promise<{boxes: {x0,y0,x1,y1,text}[]}>} boxes in the photo's pixels
 */
export async function findTextMarks(src, onProgress) {
  const W = src.naturalWidth || src.width;
  const views = [scaled(src, OCR_EDGE), scaled(src, 640)];
  views.push({ canvas: boosted(views[1].canvas), k: views[1].k });
  const words = [];
  for (let v = 0; v < views.length; v += 1) {
    const { canvas, k } = views[v];
    // eslint-disable-next-line no-await-in-loop
    const lines = await ocrLines(canvas, (p) => onProgress?.((v + p) / views.length), { psm: '11', minConf: 0 });
    lines.forEach((l) => l.words.forEach((wd) => {
      const bb = wd.bbox;
      const hgt = bb.y1 - bb.y0;
      if (hgt < canvas.height * 0.012 || hgt > canvas.height * 0.5) return;
      const anchor = wd.conf >= 55 && looksLikeWord(wd.text);
      const extra = wd.conf >= 40 && (isSymbol(wd.text) || alnumCount(wd.text) >= 1);
      if (!anchor && !extra) return;
      words.push({ x0: bb.x0 / k, y0: bb.y0 / k, x1: bb.x1 / k, y1: bb.y1 / k, text: wd.text.trim(), conf: wd.conf, anchor });
    }));
  }
  onProgress?.(1);
  // small symbols / short tokens only count next to a real word on the same line
  const anchors = words.filter((w) => w.anchor);
  const near = (w) => anchors.some((a) => {
    const ah = a.y1 - a.y0;
    const wh = w.y1 - w.y0;
    if (wh < ah * 0.5 || wh > ah * 1.5) return false; // same text size
    const cy = (w.y0 + w.y1) / 2;
    if (cy < a.y0 || cy > a.y1) return false; // on the same line
    const gap = Math.max(a.x0 - w.x1, w.x0 - a.x1);
    return gap < ah * 0.8;
  });
  const isExtraOk = (w) => w.anchor || ((isSymbol(w.text) || alnumCount(w.text) <= 3) && near(w));
  const keep = words.filter(isExtraOk);
  // merge what the passes found twice (a partial "PRE" inside "PREVIEW" -> one box)
  keep.sort((a, b) => b.conf - a.conf);
  const boxes = [];
  keep.forEach((b) => {
    const i = boxes.findIndex((x) => overlap(x, b) > 0.3);
    if (i < 0) { boxes.push({ ...b }); return; }
    const o = boxes[i];
    const [lo, hi] = (o.y1 - o.y0) <= (b.y1 - b.y0) ? [o, b] : [b, o]; // tighter, taller
    const cy = (lo.y0 + lo.y1) / 2;
    if (cy < hi.y0 || cy > hi.y1) return; // not the same line: keep the more confident
    // Same word read by two passes (one may have caught only part of it,
    // like "PR" of "PREVIEW", or swallowed picture above it): one box as wide
    // as both, as tall as the tighter one unless they're about the same.
    const similar = (hi.y1 - hi.y0) / Math.max(1, lo.y1 - lo.y0) < 1.4;
    boxes[i] = {
      x0: Math.min(o.x0, b.x0),
      x1: Math.max(o.x1, b.x1),
      y0: similar ? Math.min(o.y0, b.y0) : lo.y0,
      y1: similar ? Math.max(o.y1, b.y1) : lo.y1,
      text: b.text.length > o.text.length ? b.text : o.text,
      conf: Math.max(o.conf, b.conf),
    };
  });
  return { boxes: boxes.filter((b) => b.x1 - b.x0 < W * 0.98).map(({ x0, y0, x1, y1, text }) => ({ x0, y0, x1, y1, text })) };
}

/**
 * Paint the strokes of each word box into `mask` (photo-sized canvas).
 * Inside a slightly padded box, pixels that stand out from their local
 * surroundings are the letters; they're grown a little to cover the
 * anti-aliased edge. If that finds nothing sensible, the whole box is used.
 */
export function paintTextMarks(src, boxes, mask) {
  const W = mask.width;
  const H = mask.height;
  const mctx = mask.getContext('2d');
  boxes.forEach((b) => {
    const bh = b.y1 - b.y0;
    const pad = Math.max(2, Math.round(bh * 0.2));
    const x = Math.max(0, Math.floor(b.x0 - pad));
    const y = Math.max(0, Math.floor(b.y0 - pad));
    const w = Math.min(W, Math.ceil(b.x1 + pad)) - x;
    const h = Math.min(H, Math.ceil(b.y1 + pad)) - y;
    if (w < 2 || h < 2) return;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    ctx.drawImage(src, x, y, w, h, 0, 0, w, h);
    const px = ctx.getImageData(0, 0, w, h).data;
    const bl = document.createElement('canvas');
    bl.width = w;
    bl.height = h;
    const blctx = bl.getContext('2d');
    blctx.filter = `blur(${Math.max(2, Math.round(bh * 0.45))}px)`;
    blctx.drawImage(c, 0, 0);
    const bp = blctx.getImageData(0, 0, w, h).data;
    const diff = new Float32Array(w * h); // signed: + lighter than around, - darker
    let mean = 0;
    for (let i = 0; i < w * h; i += 1) {
      const la = 0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2];
      const lb = 0.299 * bp[i * 4] + 0.587 * bp[i * 4 + 1] + 0.114 * bp[i * 4 + 2];
      diff[i] = la - lb;
      mean += Math.abs(diff[i]);
    }
    mean /= w * h;
    const thr = Math.max(10, mean * 1.6);
    // A watermark's letters are all lighter (white text) or all darker than
    // the picture behind them. Keep that side only, so a dark object behind
    // light text (or the other way round) isn't swept up with it.
    let light = 0;
    let dark = 0;
    for (let i = 0; i < w * h; i += 1) {
      if (diff[i] > thr) light += 1;
      else if (diff[i] < -thr) dark += 1;
    }
    const sign = light >= dark ? 1 : -1;
    for (let i = 0; i < w * h; i += 1) diff[i] *= sign;
    const strokes = document.createElement('canvas');
    strokes.width = w;
    strokes.height = h;
    const sctx = strokes.getContext('2d');
    const id = sctx.createImageData(w, h);
    let on = 0;
    for (let i = 0; i < w * h; i += 1) {
      if (diff[i] > thr) {
        id.data[i * 4] = 255;
        id.data[i * 4 + 1] = 255;
        id.data[i * 4 + 2] = 255;
        id.data[i * 4 + 3] = 255;
        on += 1;
      }
    }
    const frac = on / (w * h);
    if (frac < 0.03 || frac > 0.6) {
      // no clear strokes: take the whole (padded) word box
      mctx.fillStyle = '#fff';
      mctx.fillRect(x, y, w, h);
      return;
    }
    sctx.putImageData(id, 0, 0);
    // grow the strokes so the letter edges and any glow are covered
    const grow = Math.max(2, Math.round(bh * 0.12));
    for (let dy = -grow; dy <= grow; dy += Math.max(1, grow >> 1)) {
      for (let dx = -grow; dx <= grow; dx += Math.max(1, grow >> 1)) {
        if (dx * dx + dy * dy <= grow * grow) mctx.drawImage(strokes, x + dx, y + dy);
      }
    }
  });
}

/**
 * Magic-wand select at photo pixel (px, py).
 * tolerance 0..100. nearby: also take the same colour around the selection
 * (separate letters of a word / parts of a logo).
 * Returns a mask canvas (photo-sized) or null if the click hit nothing usable.
 */
export function magicSelect(src, px, py, { tolerance = 30, nearby = true } = {}) {
  const W = src.naturalWidth || src.width;
  const H = src.naturalHeight || src.height;
  const { canvas, k } = scaled(src, 2048);
  const w = canvas.width;
  const h = canvas.height;
  const d = canvas.getContext('2d').getImageData(0, 0, w, h).data;
  const sx = Math.min(w - 1, Math.max(0, Math.round(px * k)));
  const sy = Math.min(h - 1, Math.max(0, Math.round(py * k)));
  // seed colour: 3x3 average
  let r0 = 0;
  let g0 = 0;
  let b0 = 0;
  let n0 = 0;
  for (let dy = -1; dy <= 1; dy += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      const x = Math.min(w - 1, Math.max(0, sx + dx));
      const y = Math.min(h - 1, Math.max(0, sy + dy));
      const i = (y * w + x) * 4;
      r0 += d[i]; g0 += d[i + 1]; b0 += d[i + 2]; n0 += 1;
    }
  }
  r0 /= n0; g0 /= n0; b0 /= n0;
  const tol = (tolerance / 100) * 160;
  const tol2 = tol * tol;
  const near = (i) => {
    const dr = d[i] - r0;
    const dg = d[i + 1] - g0;
    const db = d[i + 2] - b0;
    return dr * dr + dg * dg + db * db <= tol2;
  };
  const sel = new Uint8Array(w * h);
  const seen = new Uint8Array(w * h); // blobs already tried and rejected
  // one connected patch of a single colour bigger than this is background
  // (sky, water, a wall) — not a watermark
  const limit = w * h * 0.2;
  // flood from one pixel; returns its bounding box + size (or null if too big)
  const flood = (seed, cap) => {
    const stack = [seed];
    const added = [seed];
    sel[seed] = 1;
    let bx0 = seed % w;
    let bx1 = bx0;
    let by0 = (seed / w) | 0;
    let by1 = by0;
    while (stack.length) {
      const p = stack.pop();
      const x = p % w;
      const y = (p / w) | 0;
      if (x < bx0) bx0 = x;
      if (x > bx1) bx1 = x;
      if (y < by0) by0 = y;
      if (y > by1) by1 = y;
      const nb = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1];
      for (let j = 0; j < 4; j += 1) {
        const q = nb[j];
        if (q >= 0 && !sel[q] && near(q * 4)) {
          sel[q] = 1;
          stack.push(q);
          added.push(q);
          if (added.length > cap) { added.forEach((a) => { sel[a] = 0; seen[a] = 1; }); return null; }
        }
      }
    }
    return { x0: bx0, x1: bx1, y0: by0, y1: by1, n: added.length, added };
  };

  const first = flood(sy * w + sx, limit);
  if (!first) return null; // clicked the background
  let { x0, x1, y0, y1 } = first;

  if (nearby) {
    // The other letters of a word / the rest of a logo: separate blobs of the
    // same colour close by, each about the size of what was clicked. A blob
    // much bigger or taller than that is background of a similar colour.
    const unitH = y1 - y0 + 1;
    const bandY0 = Math.round(first.y0 - unitH * 0.2);
    const bandY1 = Math.round(first.y1 + unitH * 0.2);
    const cap = Math.max(first.n * 3, 400);
    for (let round = 0; round < 16; round += 1) {
      const m = Math.round(unitH * 1.2 + 6);
      const ax0 = Math.max(0, x0 - m);
      const ax1 = Math.min(w - 1, x1 + m);
      // stay on the clicked line: letters of a word share it
      const ay0 = Math.max(0, bandY0);
      const ay1 = Math.min(h - 1, bandY1);
      let grew = false;
      for (let y = ay0; y <= ay1; y += 2) {
        for (let x = ax0; x <= ax1; x += 2) {
          const q = y * w + x;
          if (sel[q] || seen[q] || !near(q * 4)) continue;
          const b = flood(q, cap);
          if (!b) continue;
          const bh = b.y1 - b.y0 + 1;
          const inBand = Math.min(b.y1, bandY1) - Math.max(b.y0, bandY0) + 1;
          if (bh > unitH * 1.6 || b.n < 6 || inBand < bh * 0.7) {
            b.added.forEach((a) => { sel[a] = 0; seen[a] = 1; });
            continue;
          }
          if (b.x0 < x0) x0 = b.x0;
          if (b.x1 > x1) x1 = b.x1;
          if (b.y0 < y0) y0 = b.y0;
          if (b.y1 > y1) y1 = b.y1;
          grew = true;
        }
      }
      if (!grew) break;
    }
  }

  const small = document.createElement('canvas');
  small.width = w;
  small.height = h;
  const sctx = small.getContext('2d');
  const id = sctx.createImageData(w, h);
  for (let i = 0; i < w * h; i += 1) {
    if (sel[i]) {
      id.data[i * 4] = 255;
      id.data[i * 4 + 1] = 255;
      id.data[i * 4 + 2] = 255;
      id.data[i * 4 + 3] = 255;
    }
  }
  sctx.putImageData(id, 0, 0);
  const out = document.createElement('canvas');
  out.width = W;
  out.height = H;
  const octx = out.getContext('2d');
  // grow ~2 px (at photo scale) to cover anti-aliased edges
  const g = Math.max(1, Math.round(2 / k));
  for (let dy = -g; dy <= g; dy += g) {
    for (let dx = -g; dx <= g; dx += g) octx.drawImage(small, dx, dy, W, H);
  }
  return out;
}
