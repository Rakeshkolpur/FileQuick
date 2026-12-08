import React, { useEffect, useRef, useState } from 'react';
import { PDFDocument, StandardFonts, rgb, degrees } from 'pdf-lib';
import ToolWorkspace from '../../tool/ToolWorkspace';
import WatermarkEditor, { makeEditCanvas, blankMask, maskHasMarks } from '../../tool/WatermarkEditor';
import SupportLink from '../../tool/SupportQR';
import BeforeAfter from '../../tool/BeforeAfter';
import Segmented from '../../tool/Segmented';
import { downloadBlob } from '../../tool/DownloadButton';
import { formatBytes } from '../../../lib/format';
import { toolFileName } from '../../../lib/fileNames';
import { zipFiles } from '../../../lib/zip';
import { openPdf, renderThumbnail } from '../../../lib/pdfjs';
import { findWatermarkCandidates } from '../../../lib/watermarkDetect';
import { loadImageFromFile, outExt, mimeFor } from '../../../lib/imageResize';
import { removeMarked, serverInpaintAvailable, preloadInpaintModel } from '../../../lib/aiInpaint';
import { findTextMarks, paintTextMarks } from '../../../lib/watermarkFind';
import { autoRemoveAvailable, autoRemove } from '../../../lib/watermarkAuto';
import { isDocumentLike, findDocWatermark, markedColor, liftDocWatermark } from '../../../lib/docWatermark';
import { consumePdfHandoff } from '../../../lib/pdfHandoff';
import { consumeHandoff } from '../../../lib/imageHandoff';

const isPdfFile = (f) => f && (f.type === 'application/pdf' || f.name?.toLowerCase().endsWith('.pdf'));
const isImageFile = (f) => f && f.type.startsWith('image/');
const baseImageFormat = (mimeType) => (mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : 'jpeg');
const hexRgb = (h) => rgb(parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255);
const COVER_SWATCHES = ['#ffffff', '#f3f4f6', '#000000', '#fef3c7'];

let uid = 0;

const toBlob = (canvas, type, q) => new Promise((resolve, reject) => {
  canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not export the image.'))), type, q);
});

/** Small thumbnail of the photo with the selection tinted red. */
function markedThumb(editCanvas, mask, maxDim = 320) {
  const k = Math.min(1, maxDim / Math.max(editCanvas.width, editCanvas.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(editCanvas.width * k));
  c.height = Math.max(1, Math.round(editCanvas.height * k));
  const ctx = c.getContext('2d');
  ctx.drawImage(editCanvas, 0, 0, c.width, c.height);
  if (mask) {
    const t = document.createElement('canvas');
    t.width = c.width;
    t.height = c.height;
    const tctx = t.getContext('2d');
    tctx.drawImage(mask, 0, 0, c.width, c.height);
    tctx.globalCompositeOperation = 'source-in';
    tctx.fillStyle = 'rgba(239, 68, 68, 0.6)';
    tctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(t, 0, 0);
  }
  return c.toDataURL('image/jpeg', 0.85);
}

/** A copy of `mask` stretched to w x h (masks are kept per photo). */
function maskCopy(mask, w, h) {
  const m = blankMask(w, h);
  m.getContext('2d').drawImage(mask, 0, 0, w, h);
  return m;
}

/** Let go of a photo job's object URLs. */
function revokeJob(j) {
  if (j?.beforeUrl) URL.revokeObjectURL(j.beforeUrl);
  if (j?.result?.url) URL.revokeObjectURL(j.result.url);
}

// Auto-detect runs one photo at a time (one OCR engine).
let detectQueue = Promise.resolve();
// Server auto-removal: one photo at a time too (the server runs one AI job at a time).
let autoQueue = Promise.resolve();

/**
 * Redact the chosen candidates from a PDF's bytes — for each occurrence,
 * redraws the SAME string at the SAME position, size and rotation in the
 * cover colour, on top of the original.
 *
 * This deliberately does NOT cover a padded bounding box. A big diagonal
 * watermark's bounding box is much larger than its visible strokes (a wide
 * rotated word's rectangle sweeps corner to corner across the page), so
 * painting that whole box would blank out real content the watermark just
 * happens to cross over. Re-printing the exact text only paints over the
 * actual ink — real content anywhere else under that bounding box, even
 * right next to a letter, is left alone.
 *
 * It hides the watermark visually; it does not strip the original text
 * object from the file (that needs content-stream surgery this tool can't
 * safely do), so treat it as "covered", not "deleted".
 */
async function redactPdf(job) {
  const doc = await PDFDocument.load(job.bytes);
  const pages = doc.getPages();
  // Regular weight, not bold, and NOT scaled up: a bold or larger copy
  // grows each glyph's own advance width, so on a multi-character string
  // every letter after the first drifts a little further from its
  // original spot — by the last letter of a long word the drift is
  // whole pixels, not a hairline. Same font, same size reproduces the
  // exact original layout, so every glyph lands exactly on itself.
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const color = hexRgb(job.coverColor || '#ffffff');
  // A ring of small rigid nudges (same size, just shifted) swallows the
  // anti-aliased edge pixels a single same-position redraw might leave
  // peeking out from under the original glyph strokes.
  const nudges = [
    [0, 0], [0.6, 0], [-0.6, 0], [0, 0.6], [0, -0.6], [0.6, 0.6], [-0.6, -0.6], [0.6, -0.6], [-0.6, 0.6],
  ];

  job.candidates
    .filter((c) => job.selected.has(c.text))
    .forEach((c) => {
      c.occurrences.forEach((o) => {
        const page = pages[o.page - 1];
        if (!page) return;
        const size = o.height || 12;
        const th = (o.angle * Math.PI) / 180;
        nudges.forEach(([ndx, ndy]) => {
          const x = o.x + ndx * Math.cos(th) - ndy * Math.sin(th);
          const y = o.y + ndx * Math.sin(th) + ndy * Math.cos(th);
          page.drawText(c.text, { x, y, size, font, color, rotate: degrees(o.angle) });
        });
      });
    });
  const bytes = await doc.save();
  return new Blob([bytes], { type: 'application/pdf' });
}

const btnPrimary = 'inline-flex items-center justify-center gap-2 rounded-xl px-5 py-2.5 font-semibold text-white bg-gradient-to-r from-purple-600 to-pink-600 hover:opacity-95 disabled:opacity-50 disabled:cursor-not-allowed transition-opacity';
const btnSecondary = 'inline-flex items-center justify-center gap-1.5 rounded-xl px-4 py-2.5 text-sm font-medium bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600 disabled:opacity-50';

/** Laid over the photo while the AI works on it. */
const WorkingOverlay = ({ p }) => (
  <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/55 text-white text-center px-4">
    <div className="h-10 w-10 rounded-full border-4 border-white/30 border-t-white animate-spin" />
    <p className="text-sm font-semibold">Removing the watermark… {Math.round(p.pct || 0)}%</p>
    {p.stage && <p className="text-xs text-white/80">{p.stage}</p>}
  </div>
);

/** Small card on the compare view while the server works — the photo stays visible. */
const ProgressCard = ({ p }) => (
  <div className="absolute inset-x-0 bottom-3 flex justify-center px-3">
    <div className="w-full max-w-xs rounded-xl bg-black/70 px-4 py-2.5 text-white shadow-lg backdrop-blur-sm">
      <div className="flex items-center gap-2">
        <span className="h-4 w-4 shrink-0 rounded-full border-2 border-white/30 border-t-white animate-spin" />
        <span className="text-sm font-semibold">Removing the watermark… {Math.round(p.pct || 0)}%</span>
      </div>
      {p.stage && <p className="mt-0.5 pl-6 text-[11px] text-white/75">{p.stage}</p>}
      <div className="mt-2 h-1 overflow-hidden rounded-full bg-white/20">
        <div className="h-full rounded-full bg-gradient-to-r from-purple-400 to-pink-400 transition-[width] duration-500" style={{ width: `${Math.max(3, Math.round(p.pct || 0))}%` }} />
      </div>
    </div>
  </div>
);

const RemoveWatermark = () => {
  const [jobs, setJobs] = useState([]);
  const [activeId, setActiveId] = useState(null); // the photo on screen
  const [batchBusy, setBatchBusy] = useState(false);
  const [error, setError] = useState(null);
  const [engine, setEngine] = useState('fast'); // fast = in browser, hq = our server
  const [hqOk, setHqOk] = useState(null);
  const [autoOk, setAutoOk] = useState(null); // server can find + remove by itself
  const addInputRef = useRef(null);
  const autoCtl = useRef(new Map()); // job id -> AbortController of its server run
  const jobsRef = useRef(jobs);
  jobsRef.current = jobs;
  const engineRef = useRef(engine);
  engineRef.current = engine;

  useEffect(() => { serverInpaintAvailable().then(setHqOk); autoRemoveAvailable().then(setAutoOk); }, []);
  // let go of the photo URLs when leaving the tool
  useEffect(() => () => jobsRef.current.forEach(revokeJob), []);

  // patch: object, or (job) => object
  const patchJob = (id, patch) => setJobs((prev) => prev.map((j) => (
    j.id === id ? { ...j, ...(typeof patch === 'function' ? patch(j) : patch) } : j
  )));

  const loadPdfJob = async (job) => {
    try {
      const ab = await job.file.arrayBuffer();
      const doc = await openPdf(ab);
      const [candidates, thumb] = await Promise.all([
        findWatermarkCandidates(doc),
        renderThumbnail(doc, 1, 240).catch(() => null),
      ]);
      const selected = new Set(candidates.filter((c) => c.confidence === 'high').map((c) => c.text));
      patchJob(job.id, {
        bytes: ab, pageCount: doc.numPages, candidates, selected, thumb, coverColor: '#ffffff', loading: false,
      });
    } catch (e) {
      patchJob(job.id, {
        loading: false,
        loadError: e?.message?.toLowerCase().includes('password')
          ? 'Password-protected — unlock it first.'
          : 'Could not read this PDF.',
      });
    }
  };

  // Photos: show it straight away. If our server can, it finds and removes
  // the watermark by itself (upload -> before/after -> download). Otherwise
  // (offline, desktop app, document pages) look for a text watermark here and
  // mark it in red, so the usual case is "drop the photo -> press Remove".
  const loadImageJob = async (job) => {
    let editCanvas;
    let auto = false;
    try {
      const img = await loadImageFromFile(job.file);
      editCanvas = makeEditCanvas(img);
      // a page / scan / screenshot of a document: its watermark (DRAFT,
      // CONFIDENTIAL, a logo stamp…) is lifted off so the text under it stays
      const doc = isDocumentLike(editCanvas);
      // decided before the photo shows, so it opens straight in the compare view
      auto = !doc && await autoRemoveAvailable();
      patchJob(job.id, {
        doc,
        autoRunning: auto,
        processing: auto ? { pct: 0, stage: 'Waiting…' } : null,
        method: doc ? 'doc' : 'ai',
        img,
        origEdit: editCanvas,
        editCanvas,
        source: img,
        mask: blankMask(editCanvas.width, editCanvas.height),
        maskVersion: 0,
        beforeUrl: URL.createObjectURL(job.file),
        thumb: markedThumb(editCanvas, null, 160),
        loading: false,
      });
    } catch (e) {
      patchJob(job.id, { loading: false, loadError: 'Could not read this image.' });
      return;
    }
    if (auto) {
      runAuto(job.id);
      return;
    }
    preloadInpaintModel();
    detectLocally(job.id, editCanvas);
  };

  const detectLocally = (id, editCanvas) => {
    const job = { id };
    patchJob(id, { detecting: true });
    const untouched = (j) => j && !j.userMarked && !j.result && !j.touch;
    detectQueue = detectQueue.then(async () => {
      if (!untouched(jobsRef.current.find((j) => j.id === job.id))) { patchJob(job.id, { detecting: false }); return; }
      try {
        const docPage = isDocumentLike(editCanvas);
        if (docPage) {
          // reading a page with OCR would mark all of its real text — look for
          // the stamp instead (one colour, thick strokes, behind / over the text)
          await new Promise((res) => { setTimeout(res, 30); });
          const hit = findDocWatermark(editCanvas, editCanvas.width, editCanvas.height);
          const now = jobsRef.current.find((j) => j.id === job.id);
          if (!untouched(now)) { patchJob(job.id, { detecting: false }); return; }
          if (hit) {
            const ctx = now.mask.getContext('2d');
            ctx.clearRect(0, 0, now.mask.width, now.mask.height);
            ctx.drawImage(hit.mask, 0, 0);
            patchJob(job.id, (j) => ({
              found: 1, marked: true, docColor: hit.color, paper: hit.paper, detecting: false, maskVersion: (j.maskVersion || 0) + 1,
            }));
            return;
          }
        }
        let { boxes } = await findTextMarks(editCanvas);
        // on a page, lots of words = the document's own text, not a watermark
        if (docPage && boxes.length > 3) boxes = [];
        const now = jobsRef.current.find((j) => j.id === job.id);
        if (!untouched(now)) { patchJob(job.id, { detecting: false }); return; }
        if (boxes.length) {
          now.mask.getContext('2d').clearRect(0, 0, now.mask.width, now.mask.height);
          paintTextMarks(editCanvas, boxes, now.mask);
        }
        patchJob(job.id, (j) => ({
          found: boxes.length, marked: boxes.length > 0, detecting: false, maskVersion: (j.maskVersion || 0) + 1,
        }));
      } catch (e) {
        patchJob(job.id, { detecting: false, detectError: e.message || 'Auto-detect is unavailable right now.' });
      }
    });
  };

  // the server finds the watermark, removes it, and sends back the cleaned
  // photo + what it changed (kept as the selection, to fix it by hand)
  const runAuto = (id) => {
    setError(null);
    autoCtl.current.get(id)?.abort();
    const ctl = new AbortController();
    autoCtl.current.set(id, ctl);
    patchJob(id, {
      processing: { pct: 0, stage: 'Waiting…' }, autoRunning: true, manual: false, autoMiss: false, nudge: false,
    });
    autoQueue = autoQueue.then(async () => {
      const job = jobsRef.current.find((j) => j.id === id);
      if (!job || ctl.signal.aborted) return;
      try {
        const r = await autoRemove(job.file, {
          signal: ctl.signal,
          onStatus: (st) => patchJob(id, {
            processing: {
              pct: st.phase === 'upload' ? st.pct * 5 : st.phase === 'ai' ? 5 + st.pct * 93 : st.phase === 'download' ? 99 : 0,
              stage: st.stage,
            },
          }),
        });
        const now = jobsRef.current.find((j) => j.id === id);
        if (!now || ctl.signal.aborted) return;
        if (!r.found) {
          // trust the server's answer (the on-device text finder is weaker
          // and would mark random words); the user can still mark it by hand
          patchJob(id, { processing: null, autoRunning: false, autoMiss: true, found: 0 });
          preloadInpaintModel();
          return;
        }
        const ctx = now.mask.getContext('2d');
        ctx.clearRect(0, 0, now.mask.width, now.mask.height);
        ctx.drawImage(r.mask, 0, 0, now.mask.width, now.mask.height);
        const ext = r.mime === 'image/png' ? 'png' : r.mime === 'image/webp' ? 'webp' : 'jpg';
        const url = URL.createObjectURL(r.blob);
        setJobs((prev) => prev.map((j) => {
          if (j.id !== id) return j;
          if (j.result?.url) URL.revokeObjectURL(j.result.url);
          return {
            ...j,
            processing: null,
            autoRunning: false,
            touch: false,
            found: 1,
            marked: true,
            byServer: true,
            maskVersion: (j.maskVersion || 0) + 1,
            firstMask: maskCopy(now.mask, now.mask.width, now.mask.height),
            result: { canvas: r.canvas, blob: r.blob, url, size: r.blob.size, name: toolFileName(j.file, 'remove-watermark', ext) },
          };
        }));
      } catch (e) {
        if (ctl.signal.aborted) return; // the user switched to selecting by hand
        const now = jobsRef.current.find((j) => j.id === id);
        patchJob(id, { processing: null, autoRunning: false, detectError: 'Automatic removal isn’t available right now.' });
        if (now) { preloadInpaintModel(); detectLocally(id, now.origEdit); }
      } finally {
        if (autoCtl.current.get(id) === ctl) autoCtl.current.delete(id);
      }
    });
  };

  // stop the automatic run and let the user mark the watermark themselves
  const selectManually = (id) => {
    autoCtl.current.get(id)?.abort();
    patchJob(id, (j) => ({
      processing: null, autoRunning: false, manual: true, detecting: false, marked: maskHasMarks(j.mask),
    }));
    preloadInpaintModel();
  };

  const addFiles = (list) => {
    const files = [...list].filter((f) => isPdfFile(f) || isImageFile(f));
    if (!files.length) { setError('Choose PDF files, or JPG / PNG / WebP images.'); return; }
    setError(null);
    const newJobs = files.map((f) => ({
      id: ++uid, file: f, kind: isPdfFile(f) ? 'pdf' : 'image', loading: true,
    }));
    setJobs((prev) => [...prev, ...newJobs]);
    const firstImage = newJobs.find((j) => j.kind === 'image');
    setActiveId((cur) => (cur && jobsRef.current.some((j) => j.id === cur) ? cur : (firstImage?.id ?? null)));
    newJobs.forEach((j) => (j.kind === 'pdf' ? loadPdfJob(j) : loadImageJob(j)));
  };

  useEffect(() => consumePdfHandoff((f) => addFiles([f]), 'document'), []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => consumeHandoff((f) => addFiles([f]), 'photo'), []); // eslint-disable-line react-hooks/exhaustive-deps

  const removeJob = (id) => {
    autoCtl.current.get(id)?.abort();
    const gone = jobsRef.current.find((j) => j.id === id);
    if (gone) revokeJob(gone);
    const rest = jobsRef.current.filter((j) => j.id !== id);
    setJobs(rest);
    if (activeId === id) setActiveId(rest.find((j) => j.kind === 'image')?.id ?? null);
  };
  const reset = () => {
    autoCtl.current.forEach((c) => c.abort());
    autoCtl.current.clear();
    jobsRef.current.forEach(revokeJob);
    setJobs([]);
    setActiveId(null);
    setError(null);
  };

  const toggleCandidate = (jobId, text) => {
    patchJob(jobId, (j) => {
      const next = new Set(j.selected);
      if (next.has(text)) next.delete(text); else next.add(text);
      return { selected: next };
    });
  };

  const imageJobs = jobs.filter((j) => j.kind === 'image' && !j.loadError);
  const pdfJobs = jobs.filter((j) => j.kind === 'pdf');
  const active = imageJobs.find((j) => j.id === activeId) || imageJobs[0] || null;
  const showsResult = (j) => !!j.result && !j.touch;

  const onMaskChange = (id, has) => patchJob(id, { marked: has, userMarked: true, nudge: false });

  /* ------------------------------------------------------------ photos */

  // AI-repaint the marked area of a full-size picture
  const cleanPhoto = (source, editMask, onStatus) => {
    const W = source.naturalWidth || source.width;
    const H = source.naturalHeight || source.height;
    return removeMarked(source, maskCopy(editMask, W, H), { engine: engineRef.current, onStatus });
  };

  // Documents: take the stamp's colour back out of the marked area, so the
  // text under it is kept (an AI repaint would rebuild that text as mush).
  const liftDoc = async (job) => {
    const picked = markedColor(job.editCanvas, job.mask);
    const color = (job.userMarked || job.touch ? picked.color : null) || job.docColor || picked.color;
    if (!color) return null;
    await new Promise((res) => { setTimeout(res, 40); }); // let the overlay paint
    return liftDocWatermark(job.source, job.mask, color, job.paper || picked.paper);
  };

  const runPhoto = async (id, label = '') => {
    const job = jobsRef.current.find((j) => j.id === id);
    if (!job || job.processing) return false;
    if (!job.marked) { patchJob(id, { nudge: true }); return false; }
    setError(null);
    patchJob(id, { processing: { pct: 0, stage: 'Starting…' }, nudge: false });
    try {
      let canvas = null;
      if (job.doc && job.method === 'doc') {
        patchJob(id, { processing: { pct: 50, stage: `${label}Lifting the watermark off the page…` } });
        canvas = await liftDoc(job);
      }
      if (!canvas) {
        canvas = await cleanPhoto(job.source, job.mask, (s) => patchJob(id, {
          processing: s.phase === 'model'
            ? { pct: 0, stage: `Loading the AI model (first time only)… ${Math.round((s.pct || 0) * 100)}%` }
            : { pct: (s.pct || 0) * 100, stage: `${label}Rebuilding area ${s.step || 1} of ${s.steps || 1}` },
        }));
      }
      const fmt = baseImageFormat(job.file.type);
      const blob = await toBlob(canvas, mimeFor(fmt), 0.95);
      const url = URL.createObjectURL(blob);
      setJobs((prev) => prev.map((j) => {
        if (j.id !== id) return j;
        if (j.result?.url) URL.revokeObjectURL(j.result.url);
        return {
          ...j,
          processing: null,
          touch: false,
          // the selection of the first pass, for "Edit the selection"
          firstMask: j.touch ? j.firstMask : maskCopy(j.mask, j.mask.width, j.mask.height),
          result: { canvas, blob, url, size: blob.size, name: toolFileName(j.file, 'remove-watermark', outExt(fmt)) },
        };
      }));
      return true;
    } catch (e) {
      patchJob(id, { processing: null });
      setError(engineRef.current === 'hq'
        ? `${e.message || 'High quality removal failed.'} You can switch to Fast — it runs on your device.`
        : (e.message || 'Something went wrong.'));
      return false;
    }
  };

  // mark what's left on the cleaned photo and run the AI again
  const touchUp = (id) => patchJob(id, (j) => {
    const editCanvas = makeEditCanvas(j.result.canvas);
    return {
      touch: true, editCanvas, source: j.result.canvas, mask: blankMask(editCanvas.width, editCanvas.height),
      marked: false, userMarked: true,
    };
  });
  const cancelTouch = (id) => patchJob(id, { touch: false });

  // back to the original photo with the selection used, to change it
  const editAgain = (id) => patchJob(id, (j) => {
    if (j.result?.url) URL.revokeObjectURL(j.result.url);
    const mask = j.firstMask
      ? maskCopy(j.firstMask, j.origEdit.width, j.origEdit.height)
      : blankMask(j.origEdit.width, j.origEdit.height);
    return {
      result: null, touch: false, manual: true, source: j.img, editCanvas: j.origEdit, mask, marked: maskHasMarks(mask), userMarked: true,
    };
  });

  // same selection on the other photos (same camera / same stamp position)
  const applyToAll = (id) => {
    const src = jobsRef.current.find((j) => j.id === id)?.mask;
    if (!src) return;
    setJobs((prev) => prev.map((j) => {
      if (j.kind !== 'image' || j.id === id || !j.mask || showsResult(j) || j.touch || j.processing) return j;
      const ctx = j.mask.getContext('2d');
      ctx.clearRect(0, 0, j.mask.width, j.mask.height);
      ctx.drawImage(src, 0, 0, j.mask.width, j.mask.height);
      const has = maskHasMarks(j.mask);
      return { ...j, marked: has, userMarked: true, detecting: false, maskVersion: (j.maskVersion || 0) + 1 };
    }));
  };

  /* -------------------------------------------------------------- PDFs */

  const runPdf = async (id) => {
    const job = jobsRef.current.find((j) => j.id === id);
    if (!job || !(job.selected?.size > 0)) return false;
    setError(null);
    patchJob(id, { processing: { pct: 0 } });
    try {
      const blob = await redactPdf(job);
      patchJob(id, { processing: null, result: { blob, size: blob.size, name: toolFileName(job.file, 'remove-watermark', 'pdf') } });
      return true;
    } catch (e) {
      patchJob(id, { processing: null });
      setError(e.message || 'Could not clean this PDF.');
      return false;
    }
  };

  /* ------------------------------------------------------------- batch */

  const pendingPhoto = (j) => j.kind === 'image' && !j.loading && !j.loadError && j.marked && !showsResult(j) && !j.processing;
  const pendingPdf = (j) => j.kind === 'pdf' && !j.loading && !j.loadError && j.selected?.size > 0 && !j.result && !j.processing;
  const pending = jobs.filter((j) => pendingPhoto(j) || pendingPdf(j));
  const done = jobs.filter((j) => j.result && !j.touch);

  const removeAll = async () => {
    setBatchBusy(true);
    const todo = pending.map((j) => j.id);
    for (let i = 0; i < todo.length; i += 1) {
      const job = jobsRef.current.find((j) => j.id === todo[i]);
      if (!job) continue; // eslint-disable-line no-continue
      if (job.kind === 'pdf') {
        await runPdf(job.id); // eslint-disable-line no-await-in-loop
      } else {
        setActiveId(job.id);
        await runPhoto(job.id, todo.length > 1 ? `File ${i + 1} of ${todo.length} · ` : ''); // eslint-disable-line no-await-in-loop
      }
    }
    setBatchBusy(false);
  };

  const downloadAll = async () => {
    const files = done.map((j) => ({ name: j.result.name, blob: j.result.blob }));
    if (!files.length) return;
    if (files.length === 1) { downloadBlob(files[0].blob, files[0].name); return; }
    const zip = await zipFiles(files);
    downloadBlob(zip, toolFileName(files[0].name, 'remove-watermark', 'zip'));
  };

  /* ---------------------------------------------------------------- UI */

  const photoStage = (j) => {
    if (j.loading) {
      return (
        <div className="grid h-64 place-items-center rounded-lg bg-gray-100 dark:bg-gray-900">
          <div className="h-8 w-8 rounded-full border-4 border-gray-300 border-t-purple-500 animate-spin" />
        </div>
      );
    }
    // the compare view: shown the moment the photo opens while the AI works
    // (both sides still the original), then the "after" side becomes the result
    const working = j.autoRunning && !j.manual && !showsResult(j);
    if (working || showsResult(j)) {
      return (
        <div className="space-y-3">
          <BeforeAfter
            key={`ba-${j.id}`}
            before={j.beforeUrl}
            after={working ? j.beforeUrl : j.result.url}
            width={j.origEdit.width}
            height={j.origEdit.height}
            alt={j.file.name}
            afterLabel={working ? 'After (working…)' : 'After'}
            overlay={working && j.processing ? <ProgressCard p={j.processing} /> : null}
          />
          <p className="text-center text-xs text-gray-500 dark:text-gray-400">
            {working
              ? 'The AI is finding and removing the watermark — the right side updates when it’s done. Drag the line any time.'
              : `${j.byServer && !j.userMarked ? 'Watermark found and removed automatically. ' : ''}Drag the line left and right to compare before and after.`}
          </p>
          {working ? (
            <div className="flex flex-wrap items-center justify-center gap-2">
              <button type="button" onClick={() => selectManually(j.id)} className={btnSecondary}>🖌 Select the watermark myself instead</button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-center gap-2">
              <button type="button" onClick={() => downloadBlob(j.result.blob, j.result.name)} className={btnPrimary}>
                ⬇ Download <span className="text-xs font-normal opacity-90">({formatBytes(j.result.size)})</span>
              </button>
              <button type="button" onClick={() => editAgain(j.id)} disabled={batchBusy} className={btnSecondary} title="Back to the original photo: add to or erase the selection with the brush, then remove again">🖌 Select manually</button>
              <button type="button" onClick={() => touchUp(j.id)} disabled={batchBusy} className={btnSecondary} title="Paint over anything left on the cleaned photo">✏️ Touch up what’s left</button>
            </div>
          )}
          <div className="text-center">
            <SupportLink className="inline-flex items-center gap-1 text-[11px] font-medium text-purple-600 hover:underline dark:text-purple-400" />
          </div>
        </div>
      );
    }
    let hint;
    if (j.processing) hint = null;
    else if (j.touch) hint = j.marked ? 'Red = what will be removed from the cleaned photo.' : 'Paint over (or click) what’s left of the watermark.';
    else if (j.detecting && !j.userMarked) hint = 'Finding the watermark… you can start marking meanwhile.';
    else if (j.nudge && !j.marked) hint = 'First mark the watermark: click it with ✨ Click-select, or paint over it with the 🖌 brush.';
    else if (j.marked && !j.userMarked) {
      hint = j.doc
        ? '✓ Watermark found on the page and marked in red. Press Remove watermark — the text under it is kept.'
        : '✓ Watermark text found and marked in red. Check it, then press Remove watermark.';
    } else if (j.marked) {
      hint = j.doc && j.method === 'doc'
        ? 'Red = the watermark to lift off. Text under it is kept.'
        : 'Red = what will be removed. The AI rebuilds the picture behind it.';
    } else {
      const why = j.found || (j.manual && !j.autoMiss && !j.detectError) ? '' : `${j.detectError || (j.autoMiss ? 'Our AI didn’t spot a watermark on this photo.' : j.doc ? 'No watermark found automatically.' : 'No text watermark found.')} `;
      hint = `${why}Click the watermark with ✨ Click-select, or paint over it with the brush.`;
    }
    const hintTone = j.nudge && !j.marked
      ? 'text-amber-600 dark:text-amber-400 font-medium'
      : j.marked && !j.userMarked && !j.touch ? 'text-emerald-600 dark:text-emerald-400' : 'text-gray-500 dark:text-gray-400';
    return (
      <div className="space-y-3">
        <WatermarkEditor
          key={`${j.id}-${j.touch ? 'touch' : 'orig'}`}
          editCanvas={j.editCanvas}
          mask={j.mask}
          version={j.maskVersion}
          detecting={j.detecting && !j.userMarked ? 'Finding the watermark…' : null}
          disabled={!!j.processing || batchBusy}
          doc={!!j.doc}
          overlay={j.processing ? <WorkingOverlay p={j.processing} /> : null}
          onChange={(has) => onMaskChange(j.id, has)}
        />
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => runPhoto(j.id)} disabled={!!j.processing || batchBusy} className={btnPrimary}>
            {j.processing ? 'Removing…' : j.touch ? '✨ Remove again' : '✨ Remove watermark'}
          </button>
          {j.touch && !j.processing && (
            <button type="button" onClick={() => cancelTouch(j.id)} className={btnSecondary}>Cancel</button>
          )}
          {autoOk && !j.doc && !j.touch && !j.processing && (
            <button type="button" onClick={() => runAuto(j.id)} disabled={batchBusy} className={btnSecondary} title="Let the AI find and remove the watermark by itself">
              🤖 Find &amp; remove automatically
            </button>
          )}
          {imageJobs.length > 1 && !j.touch && (
            <button type="button" onClick={() => applyToAll(j.id)} disabled={!j.marked || !!j.processing || batchBusy} className={btnSecondary}>
              Use this selection on all {imageJobs.length} photos
            </button>
          )}
          {j.doc && !j.processing && (
            <div className="ml-auto flex items-center gap-2">
              <span className="text-xs text-gray-500 dark:text-gray-400">Method</span>
              <Segmented
                className="!w-auto whitespace-nowrap"
                options={[{ value: 'doc', label: 'Keep text' }, { value: 'ai', label: 'AI repaint' }]}
                value={j.method}
                onChange={(v) => patchJob(j.id, { method: v })}
              />
            </div>
          )}
        </div>
        {hint && <p className={`text-xs ${hintTone}`}>{hint}</p>}
      </div>
    );
  };

  return (
    <ToolWorkspace
      file={jobs[0]?.file || null}
      accept="application/pdf,.pdf,image/jpeg,image/png,image/webp"
      multiple
      formats="Photos (JPG, PNG, WebP) or PDFs — one or many at once"
      dropTitle="Drop a photo or PDF to remove a watermark"
      dropHint="or click to browse"
      paste={false}
      onFiles={addFiles}
      onBack={reset}
      mainFirstOnMobile
      sidebar={(
        <>
          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-gray-900 dark:text-white">{jobs.length} file{jobs.length === 1 ? '' : 's'}</h3>
              <button type="button" onClick={reset} className="text-xs text-gray-400 hover:text-gray-600 dark:hover:text-gray-300">Start over</button>
            </div>
            {imageJobs.length > 0 && (
              <ol className="list-decimal pl-4 space-y-1 text-xs text-gray-500 dark:text-gray-400 leading-relaxed">
                {autoOk ? (
                  <>
                    <li>Our AI finds the watermark (text, logos, tiled stamps) and removes it — nothing to do.</li>
                    <li>Drag the line to compare before and after, then download.</li>
                    <li>Something left? <strong className="text-gray-700 dark:text-gray-200">Touch up</strong> it with the brush, or <strong className="text-gray-700 dark:text-gray-200">Edit the selection</strong>.</li>
                  </>
                ) : (
                  <>
                    <li>Text watermarks and document stamps (DRAFT, CONFIDENTIAL…) are found and marked in <span className="font-semibold text-red-500">red</span> for you.</li>
                    <li>Fix it on the photo: ✨ Click-select a logo, 🖌 brush, or ⌫ erase.</li>
                    <li>Press <strong className="text-gray-700 dark:text-gray-200">Remove watermark</strong>, drag the line to compare, and download.</li>
                  </>
                )}
              </ol>
            )}
            {pdfJobs.length > 0 && (
              <p className="text-xs text-gray-400 dark:text-gray-500 leading-relaxed">
                <strong className="text-gray-600 dark:text-gray-300">PDFs:</strong> text that repeats on most pages is
                found automatically — tick which ones to cover.
              </p>
            )}
          </section>
          {imageJobs.length > 0 && (
            <section className="pt-4 border-t border-gray-200 dark:border-gray-700 space-y-2">
              <h3 className="text-sm font-semibold text-gray-900 dark:text-white">{autoOk ? 'AI quality for touch-ups' : 'AI quality'}</h3>
              <Segmented
                options={[{ value: 'fast', label: 'Fast' }, { value: 'hq', label: 'High quality' }]}
                value={engine}
                onChange={(v) => { if (v === 'fast' || hqOk) setEngine(v); }}
              />
              <p className="text-[11px] text-gray-400 dark:text-gray-500 leading-relaxed">
                {engine === 'fast'
                  ? (autoOk ? 'Marking and touch-ups run on your device. Great for text and logos.' : 'Runs on your device — the photo is never uploaded. Great for text and logos.')
                  : 'Our server’s bigger AI model: better at large areas and edges. Only the marked parts are sent, and deleted right after.'}
                {hqOk === false && ' High quality isn’t available right now.'}
              </p>
            </section>
          )}
          <section className="pt-4 border-t border-gray-200 dark:border-gray-700 space-y-2">
            <button type="button" onClick={() => addInputRef.current?.click()} className="w-full text-xs font-medium py-2 rounded-lg bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600">
              + Add more files
            </button>
          </section>
          {error && <p className="text-sm text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-900/20 rounded-lg px-3 py-2">{error}</p>}
        </>
      )}
      footer={jobs.length > 1 && (pending.length > 1 || done.length > 1) ? (
        <div className="space-y-2">
          {pending.length > 1 && (
            <button type="button" onClick={removeAll} disabled={batchBusy} className={`${btnPrimary} w-full`}>
              {batchBusy ? 'Removing…' : `Remove from all ${pending.length} files`}
            </button>
          )}
          {done.length > 1 && (
            <button type="button" onClick={downloadAll} disabled={batchBusy} className={`${btnSecondary} w-full`}>
              ⬇ Download all {done.length} (ZIP)
            </button>
          )}
        </div>
      ) : null}
    >
      <input
        ref={addInputRef}
        type="file"
        accept="application/pdf,.pdf,image/jpeg,image/png,image/webp"
        multiple
        className="hidden"
        onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }}
      />

      <div className="space-y-4">
        {imageJobs.length > 1 && (
          <div className="flex gap-2 overflow-x-auto pb-1">
            {imageJobs.map((j) => (
              <button
                key={j.id}
                type="button"
                onClick={() => setActiveId(j.id)}
                title={j.file.name}
                className={`relative h-16 w-16 shrink-0 overflow-hidden rounded-lg border-2 bg-gray-100 dark:bg-gray-900 ${active?.id === j.id ? 'border-purple-500' : 'border-transparent hover:border-gray-300 dark:hover:border-gray-600'}`}
              >
                {j.thumb || showsResult(j)
                  ? <img src={showsResult(j) ? j.result.url : j.thumb} alt="" className="h-full w-full object-cover" />
                  : <span className="absolute inset-0 grid place-items-center"><span className="h-4 w-4 rounded-full border-2 border-gray-300 border-t-purple-500 animate-spin" /></span>}
                {showsResult(j) && <span className="absolute right-0.5 top-0.5 grid h-4 w-4 place-items-center rounded-full bg-emerald-500 text-[10px] text-white">✓</span>}
                {j.processing && <span className="absolute inset-0 grid place-items-center bg-black/40"><span className="h-4 w-4 rounded-full border-2 border-white/40 border-t-white animate-spin" /></span>}
                {!showsResult(j) && !j.processing && j.marked && <span className="absolute right-1 top-1 h-2.5 w-2.5 rounded-full bg-red-500 ring-2 ring-white dark:ring-gray-800" />}
              </button>
            ))}
          </div>
        )}

        {active && (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <p className="truncate text-sm font-medium text-gray-800 dark:text-gray-100">{active.file.name}</p>
              <button type="button" onClick={() => removeJob(active.id)} disabled={!!active.processing || batchBusy} className="shrink-0 text-xs text-gray-400 hover:text-red-500 disabled:opacity-40">
                ✕ Remove photo
              </button>
            </div>
            {photoStage(active)}
            <p className="text-[11px] text-gray-400 dark:text-gray-500">
              Only remove watermarks from photos you own or have permission to edit.
              {autoOk && !active.doc
                ? ' Automatic removal sends the photo to our server; it’s deleted as soon as the result is sent back.'
                : engine === 'hq' ? ' High quality: only the marked areas are sent to our server and deleted straight after.' : ' Fast: everything happens on your device.'}
            </p>
          </div>
        )}

        {jobs.filter((j) => j.kind === 'image' && j.loadError).map((j) => (
          <p key={j.id} className="text-xs text-red-500">
            {j.file.name}: {j.loadError}{' '}
            <button type="button" onClick={() => removeJob(j.id)} className="underline">Remove</button>
          </p>
        ))}

        {pdfJobs.map((job) => (
          <div key={job.id} className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-3">
            <div className="flex items-start gap-3">
              <div className="h-16 w-16 shrink-0 rounded-lg overflow-hidden bg-gray-100 dark:bg-gray-900 grid place-items-center">
                {job.loading ? (
                  <div className="h-5 w-5 border-2 border-gray-300 border-t-purple-500 rounded-full animate-spin" />
                ) : job.thumb ? (
                  <img src={job.thumb.dataUrl} alt="" className="h-full w-full object-cover" />
                ) : (
                  <span className="text-[10px] text-gray-400">PDF</span>
                )}
              </div>

              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <p className="truncate text-sm font-medium text-gray-800 dark:text-gray-100">{job.file.name}</p>
                  <button type="button" onClick={() => removeJob(job.id)} className="shrink-0 text-xs text-gray-400 hover:text-red-500">Remove</button>
                </div>
                <p className="text-[11px] text-gray-400 dark:text-gray-500">
                  {formatBytes(job.file.size)}{job.pageCount ? ` · ${job.pageCount} page${job.pageCount === 1 ? '' : 's'}` : ''}
                </p>

                {job.loading && <p className="mt-1 text-xs text-gray-400">Scanning…</p>}
                {job.loadError && <p className="mt-1 text-xs text-red-500">{job.loadError}</p>}

                {job.result ? (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <span className="text-xs text-emerald-600 dark:text-emerald-400">✓ Watermark removed</span>
                    <button type="button" onClick={() => downloadBlob(job.result.blob, job.result.name)} className="text-xs font-semibold text-purple-600 dark:text-purple-400 hover:underline">
                      ⬇ Download ({formatBytes(job.result.size)})
                    </button>
                    <button type="button" onClick={() => patchJob(job.id, { result: null })} className="text-xs text-gray-400 hover:underline">Change</button>
                  </div>
                ) : !job.loading && !job.loadError && (
                  job.candidates.length ? (() => {
                    const high = job.candidates.filter((c) => c.confidence === 'high');
                    const medium = job.candidates.filter((c) => c.confidence === 'medium');
                    const visible = job.showMore ? job.candidates : high;
                    return (
                      <div className="mt-2 space-y-1.5">
                        {visible.map((c) => (
                          <label key={c.text} className="flex items-center gap-2 text-xs text-gray-600 dark:text-gray-300">
                            <input
                              type="checkbox"
                              checked={job.selected.has(c.text)}
                              onChange={() => toggleCandidate(job.id, c.text)}
                              className="h-3.5 w-3.5 accent-purple-600"
                            />
                            <span className="truncate font-medium text-gray-800 dark:text-gray-100">“{c.text}”</span>
                            <span className="shrink-0 text-gray-400">{c.pagesHit}/{c.totalPages} pages</span>
                          </label>
                        ))}
                        {medium.length > 0 && (
                          <button
                            type="button"
                            onClick={() => patchJob(job.id, { showMore: !job.showMore })}
                            className="text-[11px] text-purple-600 dark:text-purple-400 hover:underline"
                          >
                            {job.showMore ? 'Hide extra matches' : high.length
                              ? `Show ${medium.length} more possible match${medium.length === 1 ? '' : 'es'}`
                              : `No obvious watermark found — show ${medium.length} weaker match${medium.length === 1 ? '' : 'es'}`}
                          </button>
                        )}
                        {(job.selected.size > 0) && (
                          <div className="flex flex-wrap items-center gap-3 pt-1">
                            <div className="flex items-center gap-1.5">
                              <span className="text-[11px] text-gray-400">Cover with</span>
                              {COVER_SWATCHES.map((sw) => (
                                <button
                                  key={sw}
                                  type="button"
                                  title={sw}
                                  onClick={() => patchJob(job.id, { coverColor: sw })}
                                  className={`h-4 w-4 rounded-full border ${job.coverColor === sw ? 'border-purple-500 ring-1 ring-purple-500' : 'border-gray-300 dark:border-gray-600'}`}
                                  style={{ backgroundColor: sw }}
                                />
                              ))}
                            </div>
                            <button type="button" onClick={() => runPdf(job.id)} disabled={!!job.processing || batchBusy} className="rounded-lg bg-gradient-to-r from-purple-600 to-pink-600 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50">
                              {job.processing ? 'Removing…' : 'Remove watermark'}
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })() : (
                    <p className="mt-1 text-xs text-gray-400">
                      No repeated watermark text found. If it’s a logo stamp, turn the page into an image (PDF to JPG) and use the photo tools here.
                    </p>
                  )
                )}
              </div>
            </div>
          </div>
        ))}
      </div>
    </ToolWorkspace>
  );
};

export default RemoveWatermark;
