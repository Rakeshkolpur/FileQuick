import React, { useCallback, useEffect, useRef, useState } from 'react';
import RangeSlider from './RangeSlider';
import Segmented from './Segmented';
import { findTextMarks, paintTextMarks, magicSelect } from '../../lib/watermarkFind';
import { findDocWatermark } from '../../lib/docWatermark';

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

/** Display size for a w x h picture in the page (fits the width, ≤ 60% of the screen height). */
export function useFitSize(boxRef, w, h) {
  const [disp, setDisp] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = boxRef.current;
    if (!el || !w || !h) return undefined;
    const fit = () => {
      const k = Math.min(2, el.clientWidth / w, (window.innerHeight * 0.6) / h);
      setDisp({ w: Math.max(1, Math.floor(w * k)), h: Math.max(1, Math.floor(h * k)) });
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    window.addEventListener('resize', fit);
    return () => { ro.disconnect(); window.removeEventListener('resize', fit); };
  }, [boxRef, w, h]);
  return disp;
}

const TOOLS = [
  { value: 'brush', label: '🖌 Brush' },
  { value: 'wand', label: '✨ Click-select' },
  { value: 'erase', label: '⌫ Eraser' },
];
const MAX_UNDO = 12;

/**
 * Mark what to remove, right on the photo in the page. Red = will be removed.
 * The `mask` canvas is edited in place (it belongs to the caller).
 *
 * props:
 *  editCanvas  the photo in edit space (makeEditCanvas)
 *  mask        mask canvas, same size; opaque = remove
 *  version     bump it after changing `mask` from outside (e.g. auto-detect) to redraw
 *  detecting   text to show while the caller is auto-detecting
 *  disabled    no editing (e.g. while the AI runs)
 *  overlay     node laid over the photo (e.g. a progress spinner)
 *  onChange(hasMarks)   after each edit by the user
 */
const WatermarkEditor = ({
  editCanvas, mask, version = 0, detecting = null, disabled = false, overlay = null, doc = false, onChange,
}) => {
  const w = editCanvas.width;
  const h = editCanvas.height;
  const viewRef = useRef(null); // shows the photo
  const overlayRef = useRef(null); // red selection on top
  const undo = useRef([]);
  const redo = useRef([]);
  const drawing = useRef(null);
  const boxRef = useRef(null);
  const disp = useFitSize(boxRef, w, h);

  const [tool, setTool] = useState('brush');
  const shortSide = Math.min(w, h);
  const [brush, setBrush] = useState(() => Math.max(6, Math.round(shortSide * 0.025)));
  const [tolerance, setTolerance] = useState(30);
  const [nearby, setNearby] = useState(true);
  const [cursor, setCursor] = useState(null);
  const [busy, setBusy] = useState(null); // text while our own auto-detect runs
  const [note, setNote] = useState(null);
  const [hasMarks, setHasMarks] = useState(false);
  const [, force] = useState(0);
  // auto-detect by the caller doesn't block: marking by hand meanwhile wins
  const locked = disabled || !!busy;

  const redraw = useCallback(() => {
    const o = overlayRef.current;
    if (!o) return;
    const octx = o.getContext('2d');
    octx.clearRect(0, 0, w, h);
    octx.drawImage(mask, 0, 0);
    octx.globalCompositeOperation = 'source-in';
    octx.fillStyle = 'rgba(239, 68, 68, 0.55)';
    octx.fillRect(0, 0, w, h);
    octx.globalCompositeOperation = 'source-over';
  }, [w, h, mask]);

  const changed = () => {
    const has = maskHasMarks(mask);
    setHasMarks(has);
    onChange?.(has);
  };

  // new photo / new mask: draw it, forget the undo history
  useEffect(() => {
    const v = viewRef.current;
    v.width = w;
    v.height = h;
    v.getContext('2d').drawImage(editCanvas, 0, 0);
    overlayRef.current.width = w;
    overlayRef.current.height = h;
    undo.current = [];
    redo.current = [];
    setNote(null);
    redraw();
    setHasMarks(maskHasMarks(mask));
  }, [editCanvas, mask]); // eslint-disable-line react-hooks/exhaustive-deps

  // the caller changed the mask (auto-detect, "use on all photos")
  useEffect(() => {
    redraw();
    setHasMarks(maskHasMarks(mask));
  }, [version]); // eslint-disable-line react-hooks/exhaustive-deps

  const snapshot = () => {
    undo.current.push(mask.getContext('2d').getImageData(0, 0, w, h));
    if (undo.current.length > MAX_UNDO) undo.current.shift();
    redo.current = [];
    force((n) => n + 1);
  };
  const restore = (from, to) => {
    if (locked || !from.current.length) return;
    const ctx = mask.getContext('2d');
    to.current.push(ctx.getImageData(0, 0, w, h));
    ctx.putImageData(from.current.pop(), 0, 0);
    redraw();
    changed();
    force((n) => n + 1);
  };
  const doUndo = () => restore(undo, redo);
  const doRedo = () => restore(redo, undo);

  // Ctrl+Z / Ctrl+Y undo / redo (not while typing somewhere)
  useEffect(() => {
    const onKey = (e) => {
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName || '') && e.target.type !== 'range') return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) doRedo(); else doUndo(); }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); doRedo(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const toPoint = (e) => {
    const r = overlayRef.current.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * w, y: ((e.clientY - r.top) / r.height) * h };
  };

  const stroke = (p0, p1) => {
    const ctx = mask.getContext('2d');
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
    if (locked) return;
    e.preventDefault();
    const p = toPoint(e);
    if (tool === 'wand') {
      // on a document page: the whole stamp in the clicked colour (its letters
      // are broken up by the text running through them)
      const stamp = doc ? findDocWatermark(editCanvas, w, h, { at: p }) : null;
      const sel = stamp?.mask || magicSelect(editCanvas, p.x, p.y, { tolerance, nearby: nearby && !doc });
      if (!sel) { setNote('That looks like part of the picture, not the watermark — click right on the watermark’s letters, lower the tolerance, or use the brush.'); return; }
      snapshot();
      mask.getContext('2d').drawImage(sel, 0, 0);
      redraw();
      changed();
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
  const onUp = () => {
    if (!drawing.current) return;
    drawing.current = null;
    changed();
  };

  const autoDetect = async () => {
    setBusy(doc ? 'Looking for the watermark…' : 'Looking for text…');
    setNote(null);
    try {
      if (doc) {
        await new Promise((res) => { setTimeout(res, 30); });
        const hit = findDocWatermark(editCanvas, w, h);
        if (!hit) {
          setNote('No watermark found on this page. Click it with Click-select, or paint over it with the brush.');
        } else {
          snapshot();
          mask.getContext('2d').drawImage(hit.mask, 0, 0);
          redraw();
          changed();
          setNote('Watermark found and marked in red. Erase anything that isn’t part of it.');
        }
        return;
      }
      const { boxes } = await findTextMarks(editCanvas, (p) => setBusy(`Looking for text… ${Math.round(p * 100)}%`));
      if (!boxes.length) {
        setNote('No text watermark found. Use Click-select on a logo, or paint over it with the brush.');
      } else {
        snapshot();
        paintTextMarks(editCanvas, boxes, mask);
        redraw();
        changed();
        setNote(`Found watermark text in ${boxes.length} place${boxes.length === 1 ? '' : 's'}. Erase anything that isn’t the watermark.`);
      }
    } catch (e) {
      setNote(e.message || 'Auto-detect failed — mark the watermark by hand.');
    } finally {
      setBusy(null);
    }
  };

  const clear = () => {
    if (locked) return;
    snapshot();
    mask.getContext('2d').clearRect(0, 0, w, h);
    redraw();
    changed();
  };

  const showCursor = cursor && tool !== 'wand' && !locked;
  const btn = 'px-2.5 py-1.5 rounded-lg text-xs font-medium bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600 disabled:opacity-40';
  const status = detecting || busy;

  return (
    <div className="space-y-2">
      <div className="grid gap-2 sm:grid-cols-[minmax(0,330px)_minmax(0,1fr)] sm:items-center">
        <Segmented options={TOOLS} value={tool} onChange={setTool} />
        {tool === 'wand' ? (
          <div className="space-y-1">
            <RangeSlider label="Colour tolerance" value={tolerance} min={5} max={80} onChange={setTolerance} suffix="%" />
            {doc ? (
              <p className="text-[11px] text-gray-500 dark:text-gray-400">Click the watermark — all of it in that colour is picked up.</p>
            ) : (
              <label className="flex items-center gap-2 text-[11px] text-gray-500 dark:text-gray-400">
                <input type="checkbox" checked={nearby} onChange={(e) => setNearby(e.target.checked)} className="accent-purple-600" />
                Take every letter of the word
              </label>
            )}
          </div>
        ) : (
          <RangeSlider label={tool === 'erase' ? 'Eraser size' : 'Brush size'} value={brush} min={2} max={Math.max(40, Math.round(shortSide * 0.15))} onChange={setBrush} suffix="px" />
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={autoDetect} disabled={locked} className={`${btn} !bg-purple-600 !text-white hover:!bg-purple-700`}>
          {doc ? '🔎 Auto-detect' : '🔎 Auto-detect text'}
        </button>
        <button type="button" onClick={doUndo} disabled={locked || !undo.current.length} className={btn} title="Undo (Ctrl+Z)">↶ Undo</button>
        <button type="button" onClick={doRedo} disabled={locked || !redo.current.length} className={btn} title="Redo (Ctrl+Y)">↷ Redo</button>
        <button type="button" onClick={clear} disabled={locked || !hasMarks} className={btn}>Clear</button>
      </div>

      <div ref={boxRef} className="w-full flex justify-center">
        <div className="relative rounded-lg overflow-hidden bg-gray-100 dark:bg-gray-900" style={{ width: disp.w || '100%', height: disp.h || 240 }}>
          <canvas ref={viewRef} className="absolute inset-0 w-full h-full" />
          <canvas
            ref={overlayRef}
            className="absolute inset-0 w-full h-full touch-none"
            style={{ cursor: locked ? 'default' : tool === 'wand' ? 'crosshair' : 'none' }}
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
          {status && !overlay && (
            <div className="pointer-events-none absolute left-1/2 top-3 -translate-x-1/2 flex items-center gap-2 rounded-full bg-black/65 px-3 py-1.5 text-xs font-medium text-white whitespace-nowrap">
              <span className="h-3 w-3 rounded-full border-2 border-white/40 border-t-white animate-spin" />
              {status}
            </div>
          )}
          {overlay}
        </div>
      </div>

      {note && <p className="text-xs text-gray-600 dark:text-gray-300 bg-gray-50 dark:bg-gray-900/50 rounded-lg px-3 py-2">{note}</p>}

    </div>
  );
};

export default WatermarkEditor;
