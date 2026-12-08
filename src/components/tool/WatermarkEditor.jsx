import React, { useCallback, useEffect, useRef, useState } from 'react';
import RangeSlider from './RangeSlider';
import Segmented from './Segmented';
import { findTextMarks, paintTextMarks, magicSelect } from '../../lib/watermarkFind';

// Selections are drawn on a copy of the photo at most this big; the mask is
// scaled up to the full photo when the watermark is removed.
export const EDIT_EDGE = 2048;

/** The photo scaled into edit space (≤ EDIT_EDGE on the long side). */
export function makeEditCanvas(src) {
  const w = src.naturalWidth || src.width;
  const h = src.naturalHeight || src.height;
  const k = Math.min(1, EDIT_EDGE / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * k));
  c.height = Math.max(1, Math.round(h * k));
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, c.width, c.height);
  return c;
}

export const blankMask = (w, h) => {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
};

/** Is anything selected on this mask? */
export function maskHasMarks(mask) {
  if (!mask) return false;
  const { width: w, height: h } = mask;
  const d = mask.getContext('2d').getImageData(0, 0, w, h).data;
  for (let i = 3; i < d.length; i += 16) if (d[i] > 0) return true;
  return false;
}

const TOOLS = [
  { value: 'brush', label: '🖌 Brush' },
  { value: 'wand', label: '✨ Click-select' },
  { value: 'erase', label: '⌫ Eraser' },
];
const MAX_UNDO = 12;

/**
 * Full-screen editor for what to remove on one photo. Red = will be removed.
 *
 * props:
 *  editCanvas  the photo in edit space (makeEditCanvas)
 *  mask        current mask canvas, same size (copied — not changed in place)
 *  otherCount  other photos in the batch (shows "use on all")
 *  onDone(maskCanvas, { toAll })   onClose()
 */
const WatermarkEditor = ({ editCanvas, mask: initialMask, otherCount = 0, title = 'Mark the watermark', doneLabel = 'Done', onDone, onClose }) => {
  const w = editCanvas.width;
  const h = editCanvas.height;
  const viewRef = useRef(null); // shows the photo
  const overlayRef = useRef(null); // red selection on top
  const maskRef = useRef(null);
  const undo = useRef([]);
  const redo = useRef([]);
  const drawing = useRef(null);

  const [tool, setTool] = useState('brush');
  const shortSide = Math.min(w, h);
  const [brush, setBrush] = useState(() => Math.max(6, Math.round(shortSide * 0.025)));
  const [tolerance, setTolerance] = useState(30);
  const [nearby, setNearby] = useState(true);
  const [cursor, setCursor] = useState(null);
  const [busy, setBusy] = useState(null); // text while auto-detect runs
  const [note, setNote] = useState(null);
  const [hasMarks, setHasMarks] = useState(false);
  const [toAll, setToAll] = useState(false);
  const [, force] = useState(0);

  // fit the photo into the space available (no upscaling past 2x)
  const boxRef = useRef(null);
  const [disp, setDisp] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return undefined;
    const fit = () => {
      const k = Math.min(2, (el.clientWidth - 16) / w, (window.innerHeight * 0.6) / h);
      setDisp({ w: Math.max(1, Math.floor(w * k)), h: Math.max(1, Math.floor(h * k)) });
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    window.addEventListener('resize', fit);
    return () => { ro.disconnect(); window.removeEventListener('resize', fit); };
  }, [w, h]);

  const redraw = useCallback(() => {
    const o = overlayRef.current;
    if (!o) return;
    const octx = o.getContext('2d');
    octx.clearRect(0, 0, w, h);
    octx.drawImage(maskRef.current, 0, 0);
    octx.globalCompositeOperation = 'source-in';
    octx.fillStyle = 'rgba(239, 68, 68, 0.55)';
    octx.fillRect(0, 0, w, h);
    octx.globalCompositeOperation = 'source-over';
    setHasMarks(maskHasMarks(maskRef.current));
  }, [w, h]);

  useEffect(() => {
    const v = viewRef.current;
    v.width = w;
    v.height = h;
    v.getContext('2d').drawImage(editCanvas, 0, 0);
    overlayRef.current.width = w;
    overlayRef.current.height = h;
    const m = blankMask(w, h);
    if (initialMask) m.getContext('2d').drawImage(initialMask, 0, 0, w, h);
    maskRef.current = m;
    redraw();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editCanvas]);

  // Esc closes; Ctrl+Z / Ctrl+Y undo / redo
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose?.();
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) doRedo(); else doUndo(); }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); doRedo(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const snapshot = () => {
    undo.current.push(maskRef.current.getContext('2d').getImageData(0, 0, w, h));
    if (undo.current.length > MAX_UNDO) undo.current.shift();
    redo.current = [];
    force((n) => n + 1);
  };
  const restore = (from, to) => {
    if (!from.current.length) return;
    const ctx = maskRef.current.getContext('2d');
    to.current.push(ctx.getImageData(0, 0, w, h));
    ctx.putImageData(from.current.pop(), 0, 0);
    redraw();
    force((n) => n + 1);
  };
  const doUndo = () => restore(undo, redo);
  const doRedo = () => restore(redo, undo);

  const toPoint = (e) => {
    const r = overlayRef.current.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * w, y: ((e.clientY - r.top) / r.height) * h };
  };

  const stroke = (p0, p1) => {
    const ctx = maskRef.current.getContext('2d');
    ctx.globalCompositeOperation = tool === 'erase' ? 'destination-out' : 'source-over';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = brush * 2;
    ctx.strokeStyle = '#fff';
    ctx.beginPath();
    ctx.moveTo(p0.x, p0.y);
    ctx.lineTo(p1.x, p1.y);
    ctx.stroke();
    ctx.globalCompositeOperation = 'source-over';
    redraw();
  };

  const onDown = (e) => {
    if (busy) return;
    e.preventDefault();
    const p = toPoint(e);
    if (tool === 'wand') {
      const sel = magicSelect(editCanvas, p.x, p.y, { tolerance, nearby });
      if (!sel) { setNote('That looks like part of the picture, not the watermark — click right on the watermark’s letters, lower the tolerance, or use the brush.'); return; }
      snapshot();
      maskRef.current.getContext('2d').drawImage(sel, 0, 0);
      redraw();
      setNote(null);
      return;
    }
    e.currentTarget.setPointerCapture?.(e.pointerId);
    snapshot();
    drawing.current = p;
    stroke(p, p);
  };
  const onMove = (e) => {
    const r = overlayRef.current.getBoundingClientRect();
    setCursor({ x: e.clientX - r.left, y: e.clientY - r.top, k: r.width / w });
    if (!drawing.current) return;
    const p = toPoint(e);
    stroke(drawing.current, p);
    drawing.current = p;
  };
  const onUp = () => { drawing.current = null; };

  const autoDetect = async () => {
    setBusy('Looking for text…');
    setNote(null);
    try {
      const { boxes } = await findTextMarks(editCanvas, (p) => setBusy(`Looking for text… ${Math.round(p * 100)}%`));
      if (!boxes.length) {
        setNote('No text watermark found. Use Click-select on a logo, or paint over it with the brush.');
      } else {
        snapshot();
        paintTextMarks(editCanvas, boxes, maskRef.current);
        redraw();
        setNote(`Found ${boxes.length} word${boxes.length === 1 ? '' : 's'}: ${boxes.slice(0, 6).map((b) => `“${b.text}”`).join(', ')}${boxes.length > 6 ? '…' : ''}. Erase anything that isn’t the watermark.`);
      }
    } catch (e) {
      setNote(e.message || 'Auto-detect failed — mark the watermark by hand.');
    } finally {
      setBusy(null);
    }
  };

  const clear = () => {
    snapshot();
    maskRef.current.getContext('2d').clearRect(0, 0, w, h);
    redraw();
  };

  const showCursor = cursor && tool !== 'wand';
  const btn = 'px-2.5 py-1.5 rounded-lg text-xs font-medium bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600 disabled:opacity-40';

  return (
    <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-2 sm:p-4" onClick={onClose}>
      <div className="bg-white dark:bg-gray-800 rounded-2xl p-3 sm:p-4 w-full max-w-5xl max-h-[96vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-semibold text-gray-900 dark:text-white">{title}</h3>
          <button type="button" onClick={onClose} aria-label="Close" className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 text-lg leading-none">✕</button>
        </div>
        <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5 mb-2">
          Everything in <span className="font-semibold text-red-500">red</span> will be removed and rebuilt by AI from the picture around it.
        </p>

        <div className="flex flex-wrap items-center gap-2 mb-2">
          <div className="w-full sm:w-auto sm:min-w-[330px]"><Segmented options={TOOLS} value={tool} onChange={setTool} /></div>
          <button type="button" onClick={autoDetect} disabled={!!busy} className={`${btn} !bg-purple-600 !text-white hover:!bg-purple-700`}>
            {busy || '🔎 Auto-detect text'}
          </button>
          <button type="button" onClick={doUndo} disabled={!undo.current.length} className={btn} title="Undo (Ctrl+Z)">↶ Undo</button>
          <button type="button" onClick={doRedo} disabled={!redo.current.length} className={btn} title="Redo (Ctrl+Y)">↷ Redo</button>
          <button type="button" onClick={clear} disabled={!hasMarks} className={btn}>Clear</button>
        </div>

        <div ref={boxRef} className="flex items-center justify-center bg-gray-100 dark:bg-gray-900 rounded-lg p-2 overflow-hidden">
          <div className="relative" style={{ width: disp.w, height: disp.h }}>
            <canvas ref={viewRef} className="absolute inset-0 w-full h-full rounded" />
            <canvas
              ref={overlayRef}
              className="absolute inset-0 w-full h-full touch-none"
              style={{ cursor: tool === 'wand' ? 'crosshair' : 'none' }}
              onPointerDown={onDown}
              onPointerMove={onMove}
              onPointerUp={onUp}
              onPointerCancel={onUp}
              onPointerLeave={() => { setCursor(null); onUp(); }}
            />
            {showCursor && (
              <div
                className={`pointer-events-none absolute rounded-full border-2 -translate-x-1/2 -translate-y-1/2 ${tool === 'erase' ? 'border-sky-400' : 'border-red-500'}`}
                style={{ left: cursor.x, top: cursor.y, width: Math.max(6, brush * 2 * cursor.k), height: Math.max(6, brush * 2 * cursor.k) }}
              />
            )}
          </div>
        </div>

        {note && <p className="mt-2 text-xs text-gray-600 dark:text-gray-300 bg-gray-50 dark:bg-gray-900/50 rounded-lg px-3 py-2">{note}</p>}

        <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
          {tool === 'wand' ? (
            <div className="space-y-1.5">
              <RangeSlider label="Colour tolerance" value={tolerance} min={5} max={80} onChange={setTolerance} suffix="%" />
              <label className="flex items-center gap-2 text-xs text-gray-600 dark:text-gray-300">
                <input type="checkbox" checked={nearby} onChange={(e) => setNearby(e.target.checked)} className="accent-purple-600" />
                Also take the same colour close by (all letters of a word)
              </label>
            </div>
          ) : (
            <RangeSlider label={tool === 'erase' ? 'Eraser size' : 'Brush size'} value={brush} min={2} max={Math.max(40, Math.round(shortSide * 0.15))} onChange={setBrush} suffix="px" />
          )}
          <div className="flex flex-col gap-2">
            {otherCount > 0 && (
              <label className="flex items-center gap-2 text-xs text-gray-600 dark:text-gray-300">
                <input type="checkbox" checked={toAll} onChange={(e) => setToAll(e.target.checked)} className="accent-purple-600" />
                Use this same selection on the other {otherCount} photo{otherCount === 1 ? '' : 's'} (watermark in the same place)
              </label>
            )}
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => onDone(maskRef.current, { toAll })}
                disabled={!hasMarks || !!busy}
                className="flex-1 py-2 rounded-lg bg-gradient-to-r from-purple-600 to-pink-600 text-white font-semibold hover:opacity-95 disabled:opacity-50"
              >
                {doneLabel}
              </button>
              <button type="button" onClick={onClose} className="py-2 px-3 rounded-lg bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 text-sm">Cancel</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default WatermarkEditor;
