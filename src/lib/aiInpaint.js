/**
 * AI watermark removal: repaint the marked parts of a photo so they look like
 * the picture behind them.
 *
 * Two engines, same interface:
 *  - 'fast'  — MI-GAN (MIT, Picsart AI Research) running IN THE BROWSER with
 *              onnxruntime-web. The photo never leaves the device. 28 MB model
 *              from /models/migan, cached by the browser after the first use.
 *  - 'hq'    — LaMa (Apache-2.0) on our server (POST /image/inpaint). Better at
 *              rebuilding big areas and structure; only the crops around the
 *              marks are sent, and the server keeps nothing.
 *
 * Both models work on small square-ish areas, so a whole 12 MP photo is never
 * pushed through them: planCrops() finds each marked area, cuts a crop with
 * enough surrounding picture for context, and only those pixels are repainted
 * — everything outside the mask stays byte-for-byte the original.
 */

const MODEL_URL = `${import.meta.env.BASE_URL || '/'}models/migan/migan_pipeline_v2.onnx`.replace(/\/{2,}/g, '/');

/* ----------------------------------------------------------- in-browser */

let _session = null;
let _worker = null;
let _seq = 0;
const _pending = new Map();

function worker() {
  if (!_worker) {
    _worker = new Worker(new URL('./inpaint.worker.js', import.meta.url), { type: 'module' });
    _worker.onmessage = (e) => {
      const { id, error } = e.data || {};
      const p = _pending.get(id);
      if (!p) return;
      _pending.delete(id);
      if (error) p.reject(new Error(error));
      else p.resolve(e.data);
    };
    _worker.onerror = (e) => {
      const err = new Error(e?.message || 'The AI engine could not start in this browser.');
      _pending.forEach((p) => p.reject(err));
      _pending.clear();
      _worker = null;
      _session = null;
    };
  }
  return _worker;
}

function call(msg, transfer = []) {
  return new Promise((resolve, reject) => {
    _seq += 1;
    const id = _seq;
    _pending.set(id, { resolve, reject });
    worker().postMessage({ ...msg, id }, transfer);
  });
}

// Read a file we serve ourselves. The desktop app loads the site from
// file://, where fetch() can't read files — XHR can.
function xhrBytes(url, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('GET', url);
    x.responseType = 'arraybuffer';
    x.onprogress = (e) => { if (e.lengthComputable) onProgress?.(e.loaded / e.total); };
    x.onload = () => (x.status === 200 || (x.status === 0 && x.response)
      ? resolve(new Uint8Array(x.response))
      : reject(new Error('Could not load the AI model.')));
    x.onerror = () => reject(new Error('Could not load the AI model.'));
    x.send();
  });
}

async function loadBytes(url, onProgress, sizeHint) {
  if (globalThis.location?.protocol === 'file:') return xhrBytes(url, onProgress);
  const res = await fetch(url);
  if (!res.ok) throw new Error('Could not download the AI model.');
  const total = Number(res.headers.get('content-length')) || sizeHint;
  const reader = res.body.getReader();
  const chunks = [];
  let got = 0;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    onProgress?.(Math.min(1, got / total));
  }
  const bytes = new Uint8Array(got);
  let off = 0;
  chunks.forEach((c) => { bytes.set(c, off); off += c.length; });
  return bytes;
}

async function getSession(onStatus) {
  if (_session) return _session;
  _session = (async () => {
    onStatus?.({ phase: 'model', pct: 0 });
    // the runtime's own wasm is loaded here and handed over, so the worker
    // never has to fetch anything itself (see xhrBytes)
    const { default: wasmUrl } = await import('../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm?url');
    let pModel = 0;
    let pWasm = 0;
    const report = () => onStatus?.({ phase: 'model', pct: 0.7 * pModel + 0.3 * pWasm });
    const [bytes, wasm] = await Promise.all([
      loadBytes(MODEL_URL, (p) => { pModel = p; report(); }, 28079181),
      loadBytes(wasmUrl, (p) => { pWasm = p; report(); }, 12666427),
    ]);
    await call({ type: 'init', bytes, wasm }, [bytes.buffer, wasm.buffer]);
    return true;
  })().catch((e) => { _session = null; throw e; });
  return _session;
}

/** Start downloading the in-browser model early (e.g. when a photo is added). */
export function preloadInpaintModel() {
  getSession().catch(() => {});
}

async function runMigan(crop, hole, onStatus) {
  await getSession(onStatus);
  const { width: w, height: h } = crop;
  const px = crop.getContext('2d').getImageData(0, 0, w, h).data;
  const mk = hole.getContext('2d').getImageData(0, 0, w, h).data;
  const n = w * h;
  const img = new Uint8Array(3 * n);
  const msk = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    img[i] = px[i * 4];
    img[n + i] = px[i * 4 + 1];
    img[2 * n + i] = px[i * 4 + 2];
    msk[i] = mk[i * 4 + 3] > 0 ? 0 : 255; // MI-GAN: 0 = fill, 255 = keep
  }
  const { out: r } = await call({ type: 'run', img, msk, w, h }, [img.buffer, msk.buffer]);
  const res = document.createElement('canvas');
  res.width = w;
  res.height = h;
  const ctx = res.getContext('2d');
  const id = ctx.createImageData(w, h);
  for (let i = 0; i < n; i += 1) {
    id.data[i * 4] = r[i];
    id.data[i * 4 + 1] = r[n + i];
    id.data[i * 4 + 2] = r[2 * n + i];
    id.data[i * 4 + 3] = 255;
  }
  ctx.putImageData(id, 0, 0);
  return res;
}

/* --------------------------------------------------------------- server */

let _serverOk = null;
/** Does our server offer the High quality engine? (checked once) */
export function serverInpaintAvailable() {
  if (!_serverOk) {
    _serverOk = import('./api')
      .then(({ api }) => api.get('/health', { timeout: 5000 }))
      .then((r) => !!r.data?.inpaint)
      .catch(() => false);
  }
  return _serverOk;
}

const toBlob = (canvas, type = 'image/png', q) => new Promise((res, rej) => {
  canvas.toBlob((b) => (b ? res(b) : rej(new Error('Could not prepare the image.'))), type, q);
});

async function runServer(crop, hole, signal) {
  const { api } = await import('./api');
  // white-on-black mask
  const m = document.createElement('canvas');
  m.width = hole.width;
  m.height = hole.height;
  const mctx = m.getContext('2d');
  mctx.fillStyle = '#000';
  mctx.fillRect(0, 0, m.width, m.height);
  mctx.drawImage(hole, 0, 0);
  const fd = new FormData();
  fd.append('image', await toBlob(crop), 'crop.png');
  fd.append('mask', await toBlob(m), 'mask.png');
  let res;
  try {
    res = await api.post('/image/inpaint', fd, { responseType: 'blob', timeout: 180000, signal });
  } catch (e) {
    if (e?.name === 'CanceledError' || e?.name === 'AbortError') throw e;
    let msg = 'The High quality engine is not reachable right now — try Fast.';
    try { msg = JSON.parse(await e?.response?.data?.text?.())?.error || msg; } catch (_) { /* keep */ }
    throw new Error(msg);
  }
  const bmp = await createImageBitmap(res.data);
  const c = document.createElement('canvas');
  c.width = crop.width;
  c.height = crop.height;
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  return c;
}

/* ----------------------------------------------------------- crop plan */

/**
 * Split the mask into areas to repaint. Nearby marks (the letters of one
 * word, a logo and its caption) are grouped so they share one crop; each crop
 * gets a margin of real picture around it for the model to copy from. Areas
 * too big for one pass are tiled.
 *
 * @returns {{x:number,y:number,w:number,h:number}[]}
 */
export function planCrops(maskCanvas, { maxSide = 1024, tile = 1024, overlap = 192 } = {}) {
  const W = maskCanvas.width;
  const H = maskCanvas.height;
  const a = maskCanvas.getContext('2d').getImageData(0, 0, W, H).data;
  const cell = Math.max(4, Math.round(Math.max(W, H) / 400));
  const gw = Math.ceil(W / cell);
  const gh = Math.ceil(H / cell);
  const grid = new Uint8Array(gw * gh);
  for (let y = 0; y < H; y += 1) {
    const gy = (y / cell) | 0;
    for (let x = 0; x < W; x += 1) {
      if (a[(y * W + x) * 4 + 3] > 0) grid[gy * gw + ((x / cell) | 0)] = 1;
    }
  }
  // join marks closer than ~4 % of the photo
  const join = Math.max(1, Math.round((Math.max(W, H) * 0.04) / cell));
  const seen = new Int32Array(gw * gh).fill(-1);
  const boxes = [];
  for (let i = 0; i < grid.length; i += 1) {
    if (!grid[i] || seen[i] >= 0) continue;
    const id = boxes.length;
    let x0 = gw;
    let y0 = gh;
    let x1 = -1;
    let y1 = -1;
    const stack = [i];
    seen[i] = id;
    while (stack.length) {
      const k = stack.pop();
      const kx = k % gw;
      const ky = (k / gw) | 0;
      if (kx < x0) x0 = kx;
      if (kx > x1) x1 = kx;
      if (ky < y0) y0 = ky;
      if (ky > y1) y1 = ky;
      for (let dy = -join; dy <= join; dy += 1) {
        const ny = ky + dy;
        if (ny < 0 || ny >= gh) continue;
        for (let dx = -join; dx <= join; dx += 1) {
          const nx = kx + dx;
          if (nx < 0 || nx >= gw) continue;
          const j = ny * gw + nx;
          if (grid[j] && seen[j] < 0) { seen[j] = id; stack.push(j); }
        }
      }
    }
    boxes.push({ x: x0 * cell, y: y0 * cell, w: (x1 - x0 + 1) * cell, h: (y1 - y0 + 1) * cell });
  }

  const crops = [];
  boxes.forEach((b) => {
    // context margin: generous for small marks, ~35 % for big ones
    const m = Math.max(48, Math.round(Math.max(b.w, b.h) * 0.35));
    let x = Math.max(0, b.x - m);
    let y = Math.max(0, b.y - m);
    let x2 = Math.min(W, b.x + b.w + m);
    let y2 = Math.min(H, b.y + b.h + m);
    // squarer crops suit both models (they work on 512 x 512)
    const side = Math.max(x2 - x, y2 - y);
    if (side <= maxSide) {
      const grow = (lo, hi, lim) => {
        const need = side - (hi - lo);
        let nlo = Math.max(0, lo - Math.floor(need / 2));
        let nhi = Math.min(lim, nlo + side);
        nlo = Math.max(0, nhi - side);
        return [nlo, nhi];
      };
      [x, x2] = grow(x, x2, W);
      [y, y2] = grow(y, y2, H);
      crops.push({ x, y, w: x2 - x, h: y2 - y });
      return;
    }
    // too big for one pass: overlapping tiles that contain part of the mask
    const step = tile - overlap;
    for (let ty = y; ; ty += step) {
      const ry = Math.max(0, Math.min(ty, H - tile));
      for (let tx = x; ; tx += step) {
        const rx = Math.max(0, Math.min(tx, W - tile));
        const r = { x: rx, y: ry, w: Math.min(tile, W - rx), h: Math.min(tile, H - ry) };
        if (hasMask(a, W, r)) crops.push(r);
        if (tx + tile >= x2) break;
      }
      if (ty + tile >= y2) break;
    }
  });
  return crops;
}

function hasMask(a, W, r) {
  for (let y = r.y; y < r.y + r.h; y += 2) {
    for (let x = r.x; x < r.x + r.w; x += 2) {
      if (a[(y * W + x) * 4 + 3] > 0) return true;
    }
  }
  return false;
}

/* --------------------------------------------------------------- public */

/**
 * Repaint the masked area of `source`.
 *
 * @param {HTMLCanvasElement|HTMLImageElement|ImageBitmap} source
 * @param {HTMLCanvasElement} maskCanvas same size; any opaque pixel = remove
 * @param {{ engine?: 'fast'|'hq', onStatus?: Function, signal?: AbortSignal }} opts
 * @returns {Promise<HTMLCanvasElement>} a new canvas, same size as the source
 */
export async function removeMarked(source, maskCanvas, { engine = 'fast', onStatus, signal } = {}) {
  const W = maskCanvas.width;
  const H = maskCanvas.height;
  const out = document.createElement('canvas');
  out.width = W;
  out.height = H;
  const octx = out.getContext('2d');
  octx.drawImage(source, 0, 0, W, H);

  // grow the mask a touch: anti-aliased edges and soft glows around text
  const grow = Math.max(1, Math.round(Math.max(W, H) / 900));
  const hole = document.createElement('canvas');
  hole.width = W;
  hole.height = H;
  const hctx = hole.getContext('2d');
  for (let dy = -grow; dy <= grow; dy += grow) {
    for (let dx = -grow; dx <= grow; dx += grow) hctx.drawImage(maskCanvas, dx, dy);
  }

  const crops = planCrops(hole);
  for (let i = 0; i < crops.length; i += 1) {
    if (signal?.aborted) throw Object.assign(new Error('Cancelled'), { name: 'AbortError' });
    const r = crops[i];
    onStatus?.({ phase: 'ai', pct: i / crops.length, step: i + 1, steps: crops.length });
    const crop = document.createElement('canvas');
    crop.width = r.w;
    crop.height = r.h;
    crop.getContext('2d').drawImage(out, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
    const cm = document.createElement('canvas');
    cm.width = r.w;
    cm.height = r.h;
    cm.getContext('2d').drawImage(hole, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);

    // eslint-disable-next-line no-await-in-loop
    const filled = engine === 'hq' ? await runServer(crop, cm, signal) : await runMigan(crop, cm, onStatus);

    // paste back ONLY the masked pixels (feathered by a pixel or two)
    const patch = document.createElement('canvas');
    patch.width = r.w;
    patch.height = r.h;
    const pctx = patch.getContext('2d');
    pctx.filter = `blur(${Math.max(0.6, grow * 0.6)}px)`;
    pctx.drawImage(cm, 0, 0);
    pctx.drawImage(cm, 0, 0); // keep the inside fully opaque after the blur
    pctx.filter = 'none';
    pctx.globalCompositeOperation = 'source-in';
    pctx.drawImage(filled, 0, 0);
    octx.drawImage(patch, r.x, r.y);
    // This tile's area is done: later (overlapping) tiles use it as real
    // picture to continue from instead of repainting it — no visible seams.
    // A band along inner edges stays open so the next tile can blend into it.
    const band = Math.round(Math.min(r.w, r.h) * 0.12);
    const ix0 = r.x > 0 ? r.x + band : 0;
    const iy0 = r.y > 0 ? r.y + band : 0;
    const ix1 = r.x + r.w < W ? r.x + r.w - band : W;
    const iy1 = r.y + r.h < H ? r.y + r.h - band : H;
    if (ix1 > ix0 && iy1 > iy0) hctx.clearRect(ix0, iy0, ix1 - ix0, iy1 - iy0);
  }
  onStatus?.({ phase: 'ai', pct: 1, step: crops.length, steps: crops.length });
  return out;
}
