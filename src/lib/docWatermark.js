/**
 * Watermarks on DOCUMENT images (a scanned / screenshotted page: white paper,
 * dark text) — a big grey "DRAFT", "CONFIDENTIAL", "COPY" stamp, often
 * diagonal and semi-transparent, lying over the text.
 *
 * AI repainting is the wrong tool there: it would rebuild the page texture
 * but wipe out the letters underneath. Instead:
 *
 *  - findDocWatermark(): the stamp is a layer of ONE colour, lighter than the
 *    text and darker than the paper, made of thick strokes. Keep the pixels in
 *    that tone band, erode away thin things (text and its anti-aliasing), and
 *    what survives in a single colour — not a page frame, not a solid shaded
 *    box — is the watermark. OCR isn't used: a page is full of real text, and
 *    the stamp is usually rotated.
 *
 *  - liftDocWatermark(): a translucent stamp darkens what's under it by about
 *    its own colour, so dividing it back out (pixel × paper / stamp colour)
 *    turns the stamp into paper again while text under it stays dark.
 */

const lumOf = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;

function pixels(src, maxEdge) {
  const W = src.naturalWidth || src.width;
  const H = src.naturalHeight || src.height;
  const k = Math.min(1, maxEdge / Math.max(W, H));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(W * k));
  c.height = Math.max(1, Math.round(H * k));
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(src, 0, 0, c.width, c.height);
  return { w: c.width, h: c.height, d: ctx.getImageData(0, 0, c.width, c.height).data };
}

/** Paper colour + how much of the picture is paper. */
function paperOf(d, n) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < n; i += 1) hist[Math.round(lumOf(d[i * 4], d[i * 4 + 1], d[i * 4 + 2]))] += 1;
  // the most common bright tone
  let peak = 255;
  for (let v = 150; v < 256; v += 1) if (hist[v] > hist[peak]) peak = v;
  let near = 0;
  for (let v = Math.max(0, peak - 12); v <= Math.min(255, peak + 12); v += 1) near += hist[v];
  let r = 0;
  let g = 0;
  let b = 0;
  let m = 0;
  for (let i = 0; i < n; i += 1) {
    const l = lumOf(d[i * 4], d[i * 4 + 1], d[i * 4 + 2]);
    if (Math.abs(l - peak) <= 6) { r += d[i * 4]; g += d[i * 4 + 1]; b += d[i * 4 + 2]; m += 1; }
  }
  return { lum: peak, share: near / n, color: m ? [r / m, g / m, b / m] : [255, 255, 255] };
}

/** Does this look like a page (mostly light, plain paper)? */
export function isDocumentLike(src) {
  const { w, h, d } = pixels(src, 400);
  const p = paperOf(d, w * h);
  const sat = Math.max(...p.color) - Math.min(...p.color);
  return p.lum >= 200 && p.share >= 0.45 && sat < 40;
}

// erode a 0/1 mask with a (2r+1) square: separable running minimum
function erode(m, w, h, r) {
  const tmp = new Uint8Array(w * h);
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    let run = 0; // length of the current run of 1s ending here
    const row = y * w;
    const runs = new Int32Array(w);
    for (let x = 0; x < w; x += 1) { run = m[row + x] ? run + 1 : 0; runs[x] = run; }
    // a pixel survives if the window [x-r, x+r] is all 1s
    for (let x = 0; x < w; x += 1) {
      const e = Math.min(w - 1, x + r);
      tmp[row + x] = runs[e] >= (e - Math.max(0, x - r) + 1) ? 1 : 0;
    }
  }
  for (let x = 0; x < w; x += 1) {
    let run = 0;
    const runs = new Int32Array(h);
    for (let y = 0; y < h; y += 1) { run = tmp[y * w + x] ? run + 1 : 0; runs[y] = run; }
    for (let y = 0; y < h; y += 1) {
      const e = Math.min(h - 1, y + r);
      out[y * w + x] = runs[e] >= (e - Math.max(0, y - r) + 1) ? 1 : 0;
    }
  }
  return out;
}

// dilate = erode the background
function dilate(m, w, h, r) {
  const inv = new Uint8Array(w * h);
  for (let i = 0; i < m.length; i += 1) inv[i] = m[i] ? 0 : 1;
  const e = erode(inv, w, h, r);
  for (let i = 0; i < e.length; i += 1) e[i] = e[i] ? 0 : 1;
  return e;
}

/**
 * Find a stamp-style watermark on a document image.
 * @param src   image / canvas
 * @param outW,outH  size of the mask to return (e.g. the edit canvas)
 * @param opts.at  {x, y} in outW×outH space: take the stamp under this point
 *                 (Click-select) instead of the biggest one
 * @returns {{ mask: HTMLCanvasElement, color: number[], paper: number[] } | null}
 */
export function findDocWatermark(src, outW, outH, opts = {}) {
  const { w, h, d } = pixels(src, 1200);
  const n = w * h;
  const paper = paperOf(d, n);
  if (paper.lum < 200 || paper.share < 0.4) return null;

  // light-to-mid tones: darker than the paper, lighter than text
  const cand = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    const l = lumOf(d[i * 4], d[i * 4 + 1], d[i * 4 + 2]);
    cand[i] = l < paper.lum - 14 && l > 105 ? 1 : 0;
  }
  const r = Math.max(2, Math.round(Math.min(w, h) / 160));
  const core = erode(cand, w, h, r);

  // connected blobs of what survived
  const lab = new Int32Array(n);
  let comps = [];
  const stack = new Int32Array(n);
  let next = 0;
  for (let s = 0; s < n; s += 1) {
    if (!core[s] || lab[s]) continue; // eslint-disable-line no-continue
    next += 1;
    let sp = 0;
    stack[sp++] = s;
    lab[s] = next;
    let area = 0;
    let x0 = w;
    let y0 = h;
    let x1 = 0;
    let y1 = 0;
    let cr = 0;
    let cg = 0;
    let cb = 0;
    while (sp) {
      const p = stack[--sp];
      const x = p % w;
      const y = (p / w) | 0;
      area += 1;
      cr += d[p * 4]; cg += d[p * 4 + 1]; cb += d[p * 4 + 2];
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      if (x > 0 && core[p - 1] && !lab[p - 1]) { lab[p - 1] = next; stack[sp++] = p - 1; }
      if (x < w - 1 && core[p + 1] && !lab[p + 1]) { lab[p + 1] = next; stack[sp++] = p + 1; }
      if (y > 0 && core[p - w] && !lab[p - w]) { lab[p - w] = next; stack[sp++] = p - w; }
      if (y < h - 1 && core[p + w] && !lab[p + w]) { lab[p + w] = next; stack[sp++] = p + w; }
    }
    const bw = x1 - x0 + 1;
    const bh = y1 - y0 + 1;
    const sides = (x0 <= 1 ? 1 : 0) + (y0 <= 1 ? 1 : 0) + (x1 >= w - 2 ? 1 : 0) + (y1 >= h - 2 ? 1 : 0);
    const solidBox = area / (bw * bh) > 0.85 && bw > 6 * r && bh > 6 * r; // shaded cell / grey panel
    if (area >= r * r * 6 && sides < 2 && !solidBox) {
      comps.push({ id: next, area, color: [cr / area, cg / area, cb / area] });
    }
  }
  // A stamp is made of strokes; a solid object (a product on a white
  // background, a photo on the page) survives a much deeper erosion — skip it.
  const deep = erode(core, w, h, 3 * r);
  const deepCount = new Map();
  for (let i = 0; i < n; i += 1) if (deep[i]) deepCount.set(lab[i], (deepCount.get(lab[i]) || 0) + 1);
  comps = comps.filter((c) => (deepCount.get(c.id) || 0) / c.area <= 0.25);
  if (!comps.length) return null;

  // the watermark = the biggest group of blobs sharing one colour
  const close = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2])) < 28;
  let best = null;
  let bestArea = 0;
  if (opts.at) {
    // Click-select: the colour of the stamp right under the click
    const cx = Math.round((opts.at.x / outW) * w);
    const cy = Math.round((opts.at.y / outH) * h);
    const rr = Math.max(2, r);
    const near = [[], [], []];
    for (let y = Math.max(0, cy - rr); y <= Math.min(h - 1, cy + rr); y += 1) {
      for (let x = Math.max(0, cx - rr); x <= Math.min(w - 1, cx + rr); x += 1) {
        const i = y * w + x;
        if (cand[i]) for (let c = 0; c < 3; c += 1) near[c].push(d[i * 4 + c]);
      }
    }
    if (near[0].length < 3) return null;
    best = near.map((a) => { a.sort((x, y) => x - y); return a[a.length >> 1]; });
    bestArea = comps.reduce((s, o) => s + (close(o.color, best) ? o.area : 0), 0);
    if (!bestArea) return null;
  } else {
    comps.forEach((c) => {
      const a = comps.reduce((s, o) => s + (close(o.color, c.color) ? o.area : 0), 0);
      if (a > bestArea) { best = c.color; bestArea = a; }
    });
    if (bestArea < n * 0.002) return null; // a few specks, not a stamp
  }
  const keepIds = new Set(comps.filter((c) => close(c.color, best)).map((c) => c.id));

  // grow back to the full letter shapes (+ the edge halo), fill small gaps
  const keep = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) keep[i] = keepIds.has(lab[i]) ? 1 : 0;
  let shape = dilate(keep, w, h, 2 * r + 1);
  shape = erode(dilate(shape, w, h, r), w, h, r);

  // Where a stroke crosses lines of text the erosion cuts it into slivers that
  // get dropped above. Grow the shape into connected stamp-coloured pixels (a
  // bounded distance, so it can't wander off along grey text) to get them back.
  const isStamp = (i) => Math.max(
    Math.abs(d[i * 4] - best[0]), Math.abs(d[i * 4 + 1] - best[1]), Math.abs(d[i * 4 + 2] - best[2]),
  ) <= 22;
  const dist = new Int16Array(n).fill(-1);
  let sp = 0;
  for (let i = 0; i < n; i += 1) if (shape[i]) { dist[i] = 0; stack[sp++] = i; }
  const grown = new Uint8Array(n);
  const reach = 8 * r;
  for (let head = 0; head < sp; head += 1) {
    const p = stack[head];
    if (dist[p] >= reach) continue; // eslint-disable-line no-continue
    const x = p % w;
    const nb = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p - w, p + w];
    for (let k = 0; k < 4; k += 1) {
      const q = nb[k];
      if (q < 0 || q >= n || dist[q] >= 0 || !isStamp(q)) continue; // eslint-disable-line no-continue
      dist[q] = dist[p] + 1;
      grown[q] = 1;
      stack[sp++] = q;
    }
  }
  const extra = dilate(grown, w, h, r);
  for (let i = 0; i < n; i += 1) if (extra[i]) shape[i] = 1;

  const small = document.createElement('canvas');
  small.width = w;
  small.height = h;
  const sctx = small.getContext('2d');
  const id = sctx.createImageData(w, h);
  for (let i = 0; i < n; i += 1) {
    if (shape[i]) { id.data[i * 4] = 255; id.data[i * 4 + 1] = 255; id.data[i * 4 + 2] = 255; id.data[i * 4 + 3] = 255; }
  }
  sctx.putImageData(id, 0, 0);
  const mask = document.createElement('canvas');
  mask.width = outW;
  mask.height = outH;
  mask.getContext('2d').drawImage(small, 0, 0, outW, outH);
  return { mask, color: best, paper: paper.color };
}

/**
 * Colour of whatever the user marked on a page (for marks made by hand):
 * the median of the marked pixels that are lighter than text.
 */
export function markedColor(editCanvas, mask) {
  const w = editCanvas.width;
  const h = editCanvas.height;
  const d = editCanvas.getContext('2d').getImageData(0, 0, w, h).data;
  const m = mask.getContext('2d').getImageData(0, 0, w, h).data;
  const paper = paperOf(d, w * h);
  const rs = [];
  const gs = [];
  const bs = [];
  for (let i = 0; i < w * h; i += 1) {
    if (m[i * 4 + 3] < 128) continue; // eslint-disable-line no-continue
    const l = lumOf(d[i * 4], d[i * 4 + 1], d[i * 4 + 2]);
    if (l > 105 && l < paper.lum - 10) { rs.push(d[i * 4]); gs.push(d[i * 4 + 1]); bs.push(d[i * 4 + 2]); }
  }
  if (rs.length < 20) return { color: null, paper: paper.color };
  const med = (a) => { a.sort((x, y) => x - y); return a[a.length >> 1]; };
  return { color: [med(rs), med(gs), med(bs)], paper: paper.color };
}

// box blur of an alpha channel (feathering the mask edge)
function blurAlpha(a, w, h, r) {
  if (r < 1) return a;
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  const win = 2 * r + 1;
  for (let y = 0; y < h; y += 1) {
    let s = 0;
    const row = y * w;
    for (let x = -r; x <= r; x += 1) s += a[row + Math.min(w - 1, Math.max(0, x))];
    for (let x = 0; x < w; x += 1) {
      tmp[row + x] = s / win;
      s += a[row + Math.min(w - 1, x + r + 1)] - a[row + Math.max(0, x - r)];
    }
  }
  for (let x = 0; x < w; x += 1) {
    let s = 0;
    for (let y = -r; y <= r; y += 1) s += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
    for (let y = 0; y < h; y += 1) {
      out[y * w + x] = s / win;
      s += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
    }
  }
  return out;
}

/**
 * The page's ink colours, learnt from outside the stamp (most common dark
 * colours, e.g. black body text and blue headings). Always includes black.
 */
function inkPalette(d, a, W, H, paper) {
  const pLum = lumOf(paper[0], paper[1], paper[2]);
  const bins = new Map();
  let total = 0;
  const step = Math.max(1, Math.floor((W * H) / 1500000));
  for (let i = 0; i < W * H; i += step) {
    if (a[i] > 0.01) continue; // eslint-disable-line no-continue
    const p = i * 4;
    if (lumOf(d[p], d[p + 1], d[p + 2]) > pLum - 70) continue; // eslint-disable-line no-continue
    const key = ((d[p] >> 4) << 8) | ((d[p + 1] >> 4) << 4) | (d[p + 2] >> 4);
    const e = bins.get(key) || [0, 0, 0, 0];
    e[0] += d[p]; e[1] += d[p + 1]; e[2] += d[p + 2]; e[3] += 1;
    bins.set(key, e);
    total += 1;
  }
  const inks = [...bins.values()]
    .filter((e) => e[3] >= Math.max(8, total * 0.02))
    .sort((x, y) => y[3] - x[3])
    .slice(0, 8)
    .map((e) => [e[0] / e[3], e[1] / e[3], e[2] / e[3]]);
  inks.push([0, 0, 0]);
  return inks;
}

/**
 * Turn the marked stamp back into paper on the full-size picture.
 * @param source  full-size image / canvas
 * @param mask    mask canvas (any size — scaled to the picture)
 * @param color   the stamp's colour [r,g,b]; paper: the paper colour
 * @returns canvas
 */
export function liftDocWatermark(source, mask, color, paper = [255, 255, 255]) {
  const W = source.naturalWidth || source.width;
  const H = source.naturalHeight || source.height;
  const out = document.createElement('canvas');
  out.width = W;
  out.height = H;
  const ctx = out.getContext('2d');
  ctx.drawImage(source, 0, 0);
  const img = ctx.getImageData(0, 0, W, H);
  const d = img.data;

  const mc = document.createElement('canvas');
  mc.width = W;
  mc.height = H;
  const mctx = mc.getContext('2d');
  mctx.imageSmoothingQuality = 'high';
  mctx.drawImage(mask, 0, 0, W, H);
  const md = mctx.getImageData(0, 0, W, H).data;
  let a = new Float32Array(W * H);
  for (let i = 0; i < W * H; i += 1) a[i] = md[i * 4 + 3] / 255;
  a = blurAlpha(a, W, H, Math.max(1, Math.round(Math.min(W, H) / 600)));

  // Each stamped pixel is explained as ink mixed with the stamp colour
  // (ink · t + stamp · (1 − t)) for the page ink colour that fits it best; the
  // stamp share is then swapped for paper. That works whether the stamp was
  // printed behind the text (Word-style watermark) or over it, keeps coloured
  // headings their real colour and leaves anti-aliased text edges intact.
  // Pixels that are plain ink-on-paper (e.g. just outside the stamp) are left.
  const inks = inkPalette(d, a, W, H, paper);
  const G = color;
  const P = paper;
  const fit = (v0, v1, v2, base, ink) => {
    const u0 = ink[0] - base[0];
    const u1 = ink[1] - base[1];
    const u2 = ink[2] - base[2];
    const w0 = v0 - base[0];
    const w1 = v1 - base[1];
    const w2 = v2 - base[2];
    const uu = u0 * u0 + u1 * u1 + u2 * u2 || 1;
    const t = Math.max(0, Math.min(1, (w0 * u0 + w1 * u1 + w2 * u2) / uu));
    const e0 = w0 - t * u0;
    const e1 = w1 - t * u1;
    const e2 = w2 - t * u2;
    return [t, e0 * e0 + e1 * e1 + e2 * e2];
  };
  for (let i = 0; i < W * H; i += 1) {
    const al = a[i];
    if (al <= 0.003) continue; // eslint-disable-line no-continue
    const p = i * 4;
    const v0 = d[p];
    const v1 = d[p + 1];
    const v2 = d[p + 2];
    let bestPaper = Infinity;
    // the stamp's own soft edge is stamp colour fading into paper
    const [, errEdge] = fit(v0, v1, v2, G, P);
    let bestStamp = errEdge;
    let bestT = 0;
    let bestInk = P;
    for (let k = 0; k < inks.length; k += 1) {
      const [t, err] = fit(v0, v1, v2, G, inks[k]);
      if (err < bestStamp) { bestStamp = err; bestT = t; bestInk = inks[k]; }
      const [, errP] = fit(v0, v1, v2, P, inks[k]);
      if (errP < bestPaper) bestPaper = errP;
    }
    let r;
    let g;
    let b;
    if (bestPaper + 300 < bestStamp) {
      // plain ink on paper — not touched by the stamp
      r = v0; g = v1; b = v2;
    } else if (bestStamp > 3 * 45 * 45) {
      // unknown colour — fall back to lifting it by the stamp's darkening
      r = Math.min(255, (v0 * P[0]) / Math.max(1, G[0]));
      g = Math.min(255, (v1 * P[1]) / Math.max(1, G[1]));
      b = Math.min(255, (v2 * P[2]) / Math.max(1, G[2]));
    } else {
      r = bestInk[0] * bestT + P[0] * (1 - bestT);
      g = bestInk[1] * bestT + P[1] * (1 - bestT);
      b = bestInk[2] * bestT + P[2] * (1 - bestT);
    }
    // whatever is left within a hair of paper (stamp edge, JPEG noise) → paper
    const dist = Math.max(Math.abs(r - P[0]), Math.abs(g - P[1]), Math.abs(b - P[2]));
    if (dist < 28) {
      const t = Math.min(1, (28 - dist) / 12);
      r += (P[0] - r) * t;
      g += (P[1] - g) * t;
      b += (P[2] - b) * t;
    }
    d[p] += (r - d[p]) * al;
    d[p + 1] += (g - d[p + 1]) * al;
    d[p + 2] += (b - d[p + 2]) * al;
  }
  ctx.putImageData(img, 0, 0);
  return out;
}
