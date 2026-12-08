/**
 * Fully automatic photo watermark removal on our server
 * (server/watermark_auto.py): the server finds the watermark, takes it off
 * and returns the cleaned photo plus a mask of what it changed (so the user
 * can still fix the selection by hand).
 *
 *   POST   /image/watermark/auto              -> { job }
 *   GET    /image/watermark/auto/<job>        -> { state, progress, message, found }
 *   GET    /image/watermark/auto/<job>/mask   -> PNG, white = changed
 *   GET    /image/watermark/auto/<job>/result -> cleaned photo (job then deleted)
 */

let _ok = null;
/** Does our server offer automatic removal? (checked once) */
export function autoRemoveAvailable() {
  if (!_ok) {
    _ok = import('./api')
      .then(({ api }) => api.get('/health', { timeout: 5000 }))
      .then((r) => !!r.data?.watermark_auto)
      .catch(() => false);
  }
  return _ok;
}

const abortError = () => {
  const e = new Error('Cancelled');
  e.name = 'AbortError';
  return e;
};
const sleep = (ms, signal) => new Promise((res, rej) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); rej(abortError()); }, { once: true });
});

const loadBlobImage = (blob) => new Promise((res, rej) => {
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.onload = () => { URL.revokeObjectURL(url); res(img); };
  img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('Could not read the result.')); };
  img.src = url;
});

/** White-on-black PNG -> canvas where opaque = selected (the editor's mask format). */
async function maskFromPng(blob) {
  const img = await loadBlobImage(blob);
  const c = document.createElement('canvas');
  c.width = img.naturalWidth;
  c.height = img.naturalHeight;
  const ctx = c.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const d = ctx.getImageData(0, 0, c.width, c.height);
  const px = d.data;
  for (let i = 0; i < px.length; i += 4) {
    const on = px[i] > 127;
    px[i] = 255; px[i + 1] = 255; px[i + 2] = 255;
    px[i + 3] = on ? 255 : 0;
  }
  ctx.putImageData(d, 0, 0);
  return c;
}

/**
 * Send one photo, wait for the server, return
 *   { found: false }  or
 *   { found: true, blob, canvas, mask }   (canvas = full-size result)
 * onStatus({ phase: 'upload'|'queued'|'ai'|'download', pct, stage })
 */
export async function autoRemove(file, { onStatus, signal } = {}) {
  const { api } = await import('./api');
  const fd = new FormData();
  fd.append('file', file, file.name || 'photo.jpg');
  onStatus?.({ phase: 'upload', pct: 0, stage: 'Uploading…' });
  const started = await api.post('/image/watermark/auto', fd, {
    timeout: 120000,
    signal,
    onUploadProgress: (e) => { if (e.total) onStatus?.({ phase: 'upload', pct: e.loaded / e.total, stage: 'Uploading…' }); },
  });
  const { job } = started.data;
  const base = `/image/watermark/auto/${job}`;
  signal?.addEventListener('abort', () => { api.delete(base).catch(() => {}); }, { once: true });

  let status;
  for (;;) {
    if (signal?.aborted) throw abortError();
    await sleep(700, signal); // eslint-disable-line no-await-in-loop
    status = (await api.get(base, { timeout: 20000, signal })).data; // eslint-disable-line no-await-in-loop
    if (status.state === 'queued') onStatus?.({ phase: 'queued', pct: 0, stage: 'Waiting for the server…' });
    else if (status.state === 'running') onStatus?.({ phase: 'ai', pct: status.progress || 0, stage: status.message || '' });
    else if (status.state === 'done') break;
    else throw new Error(status.error && status.error !== 'cancelled' ? status.error : 'Watermark removal was stopped.');
  }
  if (!status.found) {
    api.delete(base).catch(() => {});
    return { found: false };
  }

  onStatus?.({ phase: 'download', pct: 1, stage: 'Almost done…' });
  const maskRes = await api.get(`${base}/mask`, { responseType: 'blob', timeout: 60000, signal });
  const res = await api.get(`${base}/result`, { responseType: 'blob', timeout: 180000, signal });
  const blob = new Blob([res.data], { type: status.mime });
  const [img, mask] = await Promise.all([loadBlobImage(blob), maskFromPng(maskRes.data)]);
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  canvas.getContext('2d').drawImage(img, 0, 0);
  return { found: true, blob, canvas, mask, mime: status.mime };
}
