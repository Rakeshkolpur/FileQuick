import React, { useContext, useEffect, useMemo, useRef, useState } from 'react';
import ReactCrop, { centerCrop, makeAspectCrop } from 'react-image-crop';
import 'react-image-crop/dist/ReactCrop.css';
import ToolWorkspace from '../../tool/ToolWorkspace';
import { ToolBackContext } from '../../ToolWrapper';
import Segmented from '../../tool/Segmented';
import RangeSlider from '../../tool/RangeSlider';
import { downloadBlob } from '../../tool/DownloadButton';
import ResultScreen from '../../tool/ResultScreen';
import OpenInTool from '../../tool/OpenInTool';
import useObjectUrl from '../../../hooks/useObjectUrl';
import { formatBytes } from '../../../lib/format';
import { toolFileName } from '../../../lib/fileNames';
import { setJpegDpi } from '../../../lib/jpegDpi';
import { consumeHandoff } from '../../../lib/imageHandoff';
import {
  loadImageFromFile,
  rotateToCanvas,
  encodeImage,
  encodeToTargetBytes,
  outExt,
  OUTPUT_FORMATS,
  OUTPUT_FORMAT_MAP,
} from '../../../lib/imageResize';
import { cutoutBackground, loadCutout, compositeOnColor } from '../../../lib/backgroundRemoval';
import CropModal from '../../tool/CropModal';
import Lightbox from '../../tool/Lightbox';
import MatteBrush from '../../tool/MatteBrush';

const BG_SWATCHES = ['transparent', '#ffffff', '#000000', '#f43f5e', '#3b82f6', '#22c55e', '#f59e0b'];

let uid = 0;

const ASPECTS = [
  { label: 'Free', value: 0 },
  { label: '1:1', value: 1 },
  { label: '4:3', value: 4 / 3 },
  { label: '3:4', value: 3 / 4 },
  { label: '16:9', value: 16 / 9 },
  { label: '9:16', value: 9 / 16 },
];
const SCALES = [0.25, 0.5, 0.75, 1];

// Physical units for the Dimensions mode — converted to pixels at the chosen
// DPI (300 = print quality). 3.5 × 4.5 cm at 300 DPI = 413 × 531 px.
const DIM_UNITS = [
  { value: 'px', label: 'px' },
  { value: 'cm', label: 'cm' },
  { value: 'mm', label: 'mm' },
  { value: 'in', label: 'inch' },
];
const PER_INCH = { cm: 2.54, mm: 25.4, in: 1 };

const initialCrop = (aspect, w, h) =>
  aspect
    ? centerCrop(makeAspectCrop({ unit: '%', width: 80 }, aspect, w, h), w, h)
    : { unit: '%', x: 8, y: 8, width: 84, height: 84 };

const numField =
  'w-full p-2 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-900 dark:text-white text-sm focus:ring-2 focus:ring-purple-500 focus:border-transparent';
// Only ever rendered from the single-image editing screen below (batch mode's
// own copy of this kind of chip is dead code, replaced by that screen) — safe
// to give this tool's own blue accent instead of the site-wide purple.
const chip =
  'px-2.5 py-1 text-xs rounded-md bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-blue-100 dark:hover:bg-blue-900/40';
const chipActive = 'px-2.5 py-1 text-xs rounded-md bg-blue-600 text-white';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const Spinner = () => (
  <svg className="animate-spin h-5 w-5" viewBox="0 0 24 24" fill="none">
    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.4 0 0 5.4 0 12h4z" />
  </svg>
);
const Check = () => (
  <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3">
    <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
  </svg>
);

const rectFromPercent = (c, w, h) =>
  c && c.width
    ? { x: (c.x / 100) * w, y: (c.y / 100) * h, width: (c.width / 100) * w, height: (c.height / 100) * h }
    : null;

const IconBtn = ({ active, title, onClick, children }) => (
  <button
    type="button"
    title={title}
    onClick={onClick}
    className={`h-8 w-8 flex items-center justify-center rounded-lg transition-colors ${
      active
        ? 'bg-blue-600 text-white'
        : 'bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-600'
    }`}
  >
    {children}
  </button>
);

const BatchCard = ({ item, result, onRemove, onDownload, onCrop, onPreview }) => {
  const url = useObjectUrl(item.file);
  const [dl, setDl] = useState('idle');

  const croppedUrl = useMemo(() => {
    if (!item.cropRect || !item.img) return null;
    const { x, y, width, height } = item.cropRect;
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(width));
    c.height = Math.max(1, Math.round(height));
    c.getContext('2d').drawImage(item.img, x, y, width, height, 0, 0, c.width, c.height);
    return c.toDataURL('image/png');
  }, [item.cropRect, item.img]);

  const shownDims = item.cropRect
    ? `${Math.round(item.cropRect.width)}×${Math.round(item.cropRect.height)}`
    : `${item.w || '?'}×${item.h || '?'}`;

  const dlClick = async () => {
    if (dl !== 'idle') return;
    setDl('working');
    await sleep(300);
    try {
      onDownload();
      await sleep(150);
    } finally {
      setDl('done');
      setTimeout(() => setDl('idle'), 1500);
    }
  };
  return (
    <div className="rounded-xl border border-gray-200/70 dark:border-gray-700/60 bg-white dark:bg-gray-800 p-2">
      <div className="relative aspect-square rounded-lg overflow-hidden bg-gray-100 dark:bg-gray-700">
        {(croppedUrl || url) && (
          // the whole photo, letterboxed — click to see it large
          <img
            src={croppedUrl || url}
            alt={item.file.name}
            role="button"
            tabIndex={0}
            title="Click to view larger"
            onClick={() => onPreview?.(croppedUrl || url, `${item.file.name} · ${shownDims}`)}
            onKeyDown={(e) => { if (e.key === 'Enter') onPreview?.(croppedUrl || url, `${item.file.name} · ${shownDims}`); }}
            className="w-full h-full object-contain cursor-zoom-in"
          />
        )}
        {item.cropRect && (
          <span className="absolute bottom-1 left-1 rounded bg-purple-600 text-white text-[10px] px-1 py-0.5">Cropped</span>
        )}
        <button
          type="button"
          onClick={onRemove}
          className="absolute top-1 right-1 h-6 w-6 rounded-full bg-black/50 text-white text-xs hover:bg-black/70"
          title="Remove"
        >
          ✕
        </button>
        <button
          type="button"
          onClick={onCrop}
          className="absolute top-1 left-1 h-6 px-1.5 rounded-full bg-black/50 text-white text-[10px] hover:bg-black/70 flex items-center gap-1"
          title="Crop this image"
        >
          <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M6 2v14a2 2 0 002 2h14M2 6h14a2 2 0 012 2v14" />
          </svg>
          Crop
        </button>
      </div>
      <p className="mt-1.5 text-xs font-medium text-gray-800 dark:text-gray-100 truncate" title={item.file.name}>
        {item.file.name}
      </p>
      <p className="text-[11px] text-gray-400 dark:text-gray-500">
        {shownDims} · {formatBytes(item.file.size)}
      </p>
      {result && (
        <>
          <p className={`text-[11px] ${result.fits === false ? 'text-amber-600 dark:text-amber-400' : 'text-green-600 dark:text-green-400'}`}>
            → {result.width}×{result.height} · {formatBytes(result.size)}
          </p>
          <button
            type="button"
            onClick={dlClick}
            className="mt-1 w-full text-xs py-1 rounded-md bg-green-600 text-white hover:bg-green-700 flex items-center justify-center gap-1"
          >
            {dl === 'working' ? (
              <svg className="animate-spin h-3 w-3" viewBox="0 0 24 24" fill="none">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.4 0 0 5.4 0 12h4z" />
              </svg>
            ) : dl === 'done' ? (
              <><svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"><path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" /></svg> Saved</>
            ) : (
              `Download .${result.ext || outExt(result.format)}`
            )}
          </button>
        </>
      )}
    </div>
  );
};

// Keep previews compact so the controls + "send to" row below stay in view
// without scrolling (portrait photos otherwise fill the screen).
const PREVIEW_IMG = 'max-h-[260px] max-w-full w-auto object-contain';

const ImageResize = () => {
  const [items, setItems] = useState([]);
  const loadToken = useRef(0);
  const addInputRef = useRef(null);

  const [singleMode, setSingleMode] = useState('filesize'); // filesize | percent | dimensions
  const [batchMode, setBatchMode] = useState('filesize'); // filesize | percent | fit
  const [width, setWidth] = useState('');
  const [height, setHeight] = useState('');
  const [lockAspect, setLockAspect] = useState(true);
  const [dimUnit, setDimUnit] = useState('px'); // px | cm | mm | in
  const [dpi, setDpi] = useState(300);
  const [unitText, setUnitText] = useState({ w: '', h: '' }); // what the size fields show
  const [dimsTouched, setDimsTouched] = useState(false);
  const [percent, setPercent] = useState(50);
  const [fitW, setFitW] = useState(1920);
  const [fitH, setFitH] = useState(1080);
  const [allowUpscale, setAllowUpscale] = useState(false);

  // file-size mode
  const [targetValue, setTargetValue] = useState('100');
  const [targetUnit, setTargetUnit] = useState('KB');
  // When the target is too small for compression alone, scale the picture down
  // to hit it — on by default, since reducing size is what this tool is for.
  const [allowResize, setAllowResize] = useState(true);

  // output format — one dropdown, all modes. JPG by default.
  const [outFmt, setOutFmt] = useState('jpg');
  const [quality, setQuality] = useState(90);
  const [highQuality, setHighQuality] = useState(true);

  // single transform
  const [rotation, setRotation] = useState(0);
  const [cropOn, setCropOn] = useState(false); // editing the crop right now
  const [cropApplied, setCropApplied] = useState(false); // a crop is committed
  const [cropAspect, setCropAspect] = useState(0);
  const [crop, setCrop] = useState(null);
  const [completedCrop, setCompletedCrop] = useState(null);

  // batch per-image crop
  const [cropModalId, setCropModalId] = useState(null);
  const [preview, setPreview] = useState(null); // { src, caption } — click-to-enlarge popup

  // background removal (single)
  const [bgRemove, setBgRemove] = useState(false);
  const [bgColor, setBgColor] = useState('transparent');
  const [cutoutImg, setCutoutImg] = useState(null);
  const [bgBusy, setBgBusy] = useState(false);
  const [bgProgress, setBgProgress] = useState(0);
  const [bgError, setBgError] = useState(null);
  const [showBrush, setShowBrush] = useState(false);

  const [results, setResults] = useState([]);
  const [, setDirty] = useState(true);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(null);
  const [error, setError] = useState(null);

  // Single-image editing screen: which tab of the right-hand panel is open.
  const [activeTab, setActiveTab] = useState('download');

  const isBatch = items.length > 1;
  const single = items.length === 1 ? items[0] : null;
  const mode = isBatch ? batchMode : singleMode;
  const isSizeMode = mode === 'filesize';

  const markDirty = () => {
    setDirty(true);
    setResults([]);
    setProgress(null);
  };

  const loadItem = async (file, id) => {
    try {
      const img = await loadImageFromFile(file);
      setItems((prev) => prev.map((it) => (it.id === id ? { ...it, img, w: img.naturalWidth, h: img.naturalHeight } : it)));
    } catch (e) {
      setItems((prev) => prev.map((it) => (it.id === id ? { ...it, error: e.message } : it)));
    }
  };

  const addFiles = (fileList) => {
    const imgs = [...fileList].filter((f) => f.type.startsWith('image/'));
    if (!imgs.length) {
      setError('Please choose image files.');
      return;
    }
    setError(null);
    markDirty();
    setRotation(0);
    setCropOn(false);
    setDimsTouched(false);
    setBgRemove(false);
    setCutoutImg(null);
    setBgError(null);
    setCropOn(false);
    setCropApplied(false);
    setCompletedCrop(null);
    setActiveTab('download');
    const next = imgs.map((file) => ({ id: ++uid, file, img: null, w: 0, h: 0 }));
    setItems((prev) => [...prev, ...next]);
    next.forEach((it) => loadItem(it.file, it.id));
  };

  const removeItem = (id) => {
    setItems((prev) => prev.filter((it) => it.id !== id));
    markDirty();
  };
  const reset = () => {
    loadToken.current += 1;
    setItems([]);
    setResults([]);
    setError(null);
    setRotation(0);
    setCropOn(false);
    setDimsTouched(false);
    setBgRemove(false);
    setCutoutImg(null);
    setBgError(null);
    setShowBrush(false);
    setCropApplied(false);
    setCompletedCrop(null);
    setActiveTab('download');
  };

  const setItemCrop = (id, rect) => {
    setItems((prev) => prev.map((it) => (it.id === id ? { ...it, cropRect: rect || undefined } : it)));
    setCropModalId(null);
    markDirty();
  };

  const toggleBg = async () => {
    if (bgRemove) {
      setBgRemove(false);
      markDirty();
      return;
    }
    markDirty();
    setActiveTab('tools');
    if (cutoutImg) {
      setBgRemove(true);
      return;
    }
    if (!single?.file) return;
    setBgBusy(true);
    setBgError(null);
    setBgProgress(0);
    try {
      const blob = await cutoutBackground(single.file, setBgProgress);
      const img = await loadCutout(blob);
      setCutoutImg(img);
      setBgRemove(true);
      setDimsTouched(false);
    } catch (e) {
      setBgError('Background removal failed. The model may still be downloading — try again in a moment.');
    } finally {
      setBgBusy(false);
    }
  };

  useEffect(() => consumeHandoff((f) => addFiles([f]), 'image'), []); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- single work source: (bg-removed + colour) -> rotated ----
  const needsAlpha = bgRemove && bgColor === 'transparent';
  const baseSource = useMemo(() => {
    if (bgRemove && cutoutImg) return compositeOnColor(cutoutImg, bgColor);
    return single?.img || null;
  }, [bgRemove, cutoutImg, bgColor, single?.img]);

  const workSource = useMemo(
    () => (baseSource ? rotateToCanvas(baseSource, rotation) : null),
    [baseSource, rotation],
  );
  // Preview URL. Untouched photo → show the file itself (no re-encode: a
  // synchronous toDataURL of a 12 MP photo froze the page ~200ms on upload).
  // Rotated / background-removed → encode off the main thread with toBlob.
  const [workUrl, setWorkUrl] = useState(null);
  const untouched = !!single?.img && baseSource === single.img && rotation === 0;
  useEffect(() => {
    if (!workSource) { setWorkUrl(null); return undefined; }
    let url = null;
    let cancelled = false;
    if (untouched) {
      url = URL.createObjectURL(single.file);
      setWorkUrl(url);
    } else {
      workSource.toBlob((b) => {
        if (cancelled || !b) return;
        url = URL.createObjectURL(b);
        setWorkUrl(url);
      }, 'image/png');
    }
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [workSource, untouched, single?.file]);
  const natW = workSource?.width || single?.w || 0;
  const natH = workSource?.height || single?.h || 0;

  const cropRect = useMemo(() => {
    if (!cropApplied || !completedCrop || !completedCrop.width || !natW) return null;
    return rectFromPercent(completedCrop, natW, natH);
  }, [cropApplied, completedCrop, natW, natH]);

  const srcW = cropRect ? Math.round(cropRect.width) : natW;
  const srcH = cropRect ? Math.round(cropRect.height) : natH;
  const ratio = srcH ? srcW / srcH : 1;

  // preview of the committed crop
  const croppedPreviewUrl = useMemo(() => {
    if (!cropApplied || !cropRect || !workSource) return null;
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(cropRect.width));
    c.height = Math.max(1, Math.round(cropRect.height));
    c.getContext('2d').drawImage(
      workSource,
      cropRect.x, cropRect.y, cropRect.width, cropRect.height,
      0, 0, c.width, c.height,
    );
    return c.toDataURL('image/png');
  }, [cropApplied, cropRect, workSource]);

  // Current edited image (rotation/crop/background applied) as a blob, for
  // handing off to another tool mid-edit. Falls back to the original file
  // untouched when nothing has been changed yet, to avoid a needless re-encode.
  const getCurrentImage = () => new Promise((resolve) => {
    if (!single) { resolve(null); return; }
    const hasEdits = rotation !== 0 || bgRemove || cropApplied;
    if (!hasEdits || !workSource) { resolve(single.file); return; }
    const w = cropRect ? Math.round(cropRect.width) : natW;
    const h = cropRect ? Math.round(cropRect.height) : natH;
    const c = document.createElement('canvas');
    c.width = Math.max(1, w);
    c.height = Math.max(1, h);
    const ctx = c.getContext('2d');
    if (cropRect) ctx.drawImage(workSource, cropRect.x, cropRect.y, cropRect.width, cropRect.height, 0, 0, c.width, c.height);
    else ctx.drawImage(workSource, 0, 0);
    c.toBlob((b) => resolve(b || single.file), 'image/png');
  });

  useEffect(() => {
    if (single && !dimsTouched && srcW && srcH) {
      setWidth(String(srcW));
      setHeight(String(srcH));
    }
  }, [single, dimsTouched, srcW, srcH]);

  const onWidth = (v) => {
    setDimsTouched(true);
    markDirty();
    const w = Math.max(0, Math.round(Number(v) || 0));
    setWidth(v === '' ? '' : String(w));
    if (lockAspect && ratio && w) setHeight(String(Math.max(1, Math.round(w / ratio))));
  };
  const onHeight = (v) => {
    setDimsTouched(true);
    markDirty();
    const h = Math.max(0, Math.round(Number(v) || 0));
    setHeight(v === '' ? '' : String(h));
    if (lockAspect && ratio && h) setWidth(String(Math.max(1, Math.round(h * ratio))));
  };
  const applyScale = (s) => {
    setDimsTouched(true);
    markDirty();
    setWidth(String(Math.max(1, Math.round(srcW * s))));
    setHeight(String(Math.max(1, Math.round(srcH * s))));
  };

  // Width/height are always kept in pixels; the fields can show cm / mm / inch.
  const safeDpi = Math.max(1, Number(dpi) || 300);
  const pxToUnit = (px) => (dimUnit === 'px' ? px : Math.round(((px / safeDpi) * PER_INCH[dimUnit]) * 100) / 100);
  const unitToPx = (v) => (dimUnit === 'px' ? v : (v / PER_INCH[dimUnit]) * safeDpi);
  useEffect(() => {
    // refresh a field only when it no longer matches the pixels (keeps "3." while typing)
    const sync = (text, px) => {
      if (px === '') return '';
      const n = parseFloat(text);
      return Number.isFinite(n) && Math.abs(unitToPx(n) - Number(px)) < 1 ? text : String(pxToUnit(Number(px)));
    };
    setUnitText((t) => ({ w: sync(t.w, width), h: sync(t.h, height) }));
  }, [width, height, dimUnit, safeDpi]); // eslint-disable-line react-hooks/exhaustive-deps
  const onUnitDim = (axis, text) => {
    setUnitText((t) => ({ ...t, [axis]: text }));
    const n = parseFloat(text);
    const px = text === '' ? '' : (n > 0 ? String(Math.max(1, Math.round(unitToPx(n)))) : null);
    if (px === null) return;
    if (axis === 'w') onWidth(px); else onHeight(px);
  };
  const unitLabel = DIM_UNITS.find((u) => u.value === dimUnit)?.label || 'px';

  const dimFields = (
    <>
      <div className="flex flex-wrap items-center gap-1.5">
        {DIM_UNITS.map((u) => (
          <button
            key={u.value}
            type="button"
            onClick={() => setDimUnit(u.value)}
            className={dimUnit === u.value ? chipActive : chip}
          >
            {u.label}
          </button>
        ))}
        {dimUnit !== 'px' && (
          <label className="ml-auto flex items-center gap-1 text-xs text-gray-600 dark:text-gray-300">
            DPI
            <input
              type="number"
              min="1"
              value={dpi}
              onChange={(e) => { setDpi(e.target.value); markDirty(); }}
              className="w-16 p-1 rounded-md border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-900 dark:text-white text-xs"
            />
          </label>
        )}
      </div>
      <div className="grid grid-cols-2 gap-2">
        <label className="text-xs">
          <span className="block mb-1 font-medium text-gray-600 dark:text-gray-300">Width ({unitLabel})</span>
          <input type="number" min="0" step="any" value={unitText.w} onChange={(e) => onUnitDim('w', e.target.value)} className={numField} />
        </label>
        <label className="text-xs">
          <span className="block mb-1 font-medium text-gray-600 dark:text-gray-300">Height ({unitLabel})</span>
          <input type="number" min="0" step="any" value={unitText.h} onChange={(e) => onUnitDim('h', e.target.value)} className={numField} />
        </label>
      </div>
      {dimUnit !== 'px' && (
        <p className="text-[11px] text-gray-400 dark:text-gray-500">
          = {width || '–'} × {height || '–'} px at {safeDpi} DPI. 300 DPI is print quality — e.g. a 3.5 × 4.5 cm photo is 413 × 531 px.
        </p>
      )}
    </>
  );

  const rotate = (delta) => {
    markDirty();
    setRotation((r) => (((r + delta) % 360) + 360) % 360);
    setDimsTouched(false);
    // rotation invalidates crop coordinates
    setCropOn(false);
    setCropApplied(false);
    setCrop(null);
    setCompletedCrop(null);
  };
  const startCrop = () => {
    markDirty();
    const c = completedCrop && completedCrop.width ? completedCrop : initialCrop(cropAspect, natW, natH);
    setCrop(c);
    setCompletedCrop(c);
    setCropOn(true);
    // Stay on whatever settings tab is open: jumping to "Tools" hid the KB /
    // size settings the user had just entered, and they didn't come back.
    // Everything cropping needs sits next to the image (toolbar below).
  };
  const applyCrop = () => {
    setCropOn(false);
    setCropApplied(Boolean(completedCrop && completedCrop.width));
    setDimsTouched(false);
    markDirty();
  };
  const cancelCrop = () => {
    setCropOn(false);
    if (!cropApplied) {
      setCrop(null);
      setCompletedCrop(null);
    }
  };
  const removeCrop = () => {
    setCropOn(false);
    setCropApplied(false);
    setCrop(null);
    setCompletedCrop(null);
    setDimsTouched(false);
    markDirty();
  };
  const pickAspect = (a) => {
    setCropAspect(a);
    markDirty();
    if (cropOn) {
      const c = initialCrop(a, natW, natH);
      setCrop(c);
      setCompletedCrop(c);
      setDimsTouched(false);
    }
  };
  const resetTransform = () => {
    markDirty();
    setRotation(0);
    setCropOn(false);
    setCropApplied(false);
    setCrop(null);
    setCompletedCrop(null);
    setDimsTouched(false);
  };

  const fmtInfo = OUTPUT_FORMAT_MAP[outFmt] || OUTPUT_FORMAT_MAP.jpg;
  const isPdf = outFmt === 'pdf';
  // All 5 formats are always offered. JPG/JPEG/PDF can't hold transparency,
  // so if the background is left transparent, encodeImage's own JPEG path
  // fills it white when exporting to one of those — no format is hidden.
  const encFormat = fmtInfo.enc;
  // Format we ask the target-size encoder for (never 'pdf').
  const outFormat = isPdf ? 'jpeg' : encFormat;
  const showQuality = outFmt !== 'png';
  const willFlattenAlpha = needsAlpha && encFormat === 'jpeg';

  const targetBytes = useMemo(() => {
    const n = parseFloat(targetValue);
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.round(n * (targetUnit === 'MB' ? 1024 * 1024 : 1024));
  }, [targetValue, targetUnit]);

  const singleOutDims = useMemo(() => {
    if (singleMode === 'percent') {
      return { w: Math.max(1, Math.round(srcW * (percent / 100))), h: Math.max(1, Math.round(srcH * (percent / 100))) };
    }
    return { w: Number(width) || srcW, h: Number(height) || srcH };
  }, [singleMode, percent, width, height, srcW, srcH]);

  const dimsFor = (it) => {
    const w = it.cropRect ? Math.round(it.cropRect.width) : it.w;
    const h = it.cropRect ? Math.round(it.cropRect.height) : it.h;
    if (batchMode === 'percent') {
      return { w: Math.max(1, Math.round(w * (percent / 100))), h: Math.max(1, Math.round(h * (percent / 100))) };
    }
    if (batchMode === 'filesize') return { w, h };
    let s = Math.min(fitW / w, fitH / h);
    if (s > 1 && !allowUpscale) s = 1;
    return { w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(h * s)) };
  };

  const anyResult = results.some(Boolean);
  // bgBusy: wait for background removal, or the export would still have the old background
  const ready = items.length > 0 && items.every((it) => it.img) && !busy && !bgBusy && (!isSizeMode || targetBytes);

  // Encode one image (size-targeted or fixed-quality), then wrap to PDF if asked.
  // A PDF page adds ~1–2 KB, so aim the image a little under the target.
  const encodeResult = async (src, cr, d) => {
    let r;
    if (isSizeMode) {
      const aim = isPdf ? Math.max(1024, targetBytes - 2048) : targetBytes;
      r = await encodeToTargetBytes(src, {
        cropRect: cr, width: d.w, height: d.h, format: outFormat, targetBytes: aim, highQuality, allowResize,
      });
    } else {
      const blob = await encodeImage(src, {
        cropRect: cr, width: d.w, height: d.h, format: outFormat, quality: quality / 100, highQuality,
      });
      r = { blob, width: d.w, height: d.h, format: outFormat, fits: true, resized: false };
    }
    // sized in cm / mm / inch: record the DPI so it prints at that size
    if (!isBatch && (singleMode === 'dimensions' || isSizeMode) && dimUnit !== 'px' && r.blob.type === 'image/jpeg') {
      r = { ...r, blob: await setJpegDpi(r.blob, safeDpi) };
    }
    if (isPdf) {
      // pdf-lib is big — fetch it only when someone actually exports a PDF
      const { singleImageToPdf } = await import('../../../lib/imagesToPdf');
      const pdf = await singleImageToPdf(r.blob);
      r = { ...r, blob: pdf, format: 'pdf' };
    }
    return { ...r, size: r.blob.size, ext: fmtInfo.ext };
  };

  const run = async () => {
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      if (single) {
        const r = await encodeResult(workSource, cropRect, singleOutDims);
        setResults([r]);
      } else {
        const out = [];
        setProgress({ done: 0, total: items.length });
        for (let i = 0; i < items.length; i += 1) {
          const it = items[i];
          if (!it.img) {
            out.push(null);
          } else {
            // eslint-disable-next-line no-await-in-loop
            out.push(await encodeResult(it.img, it.cropRect || undefined, dimsFor(it)));
          }
          setProgress({ done: i + 1, total: items.length });
        }
        setResults(out);
      }
      setDirty(false);
    } catch (e) {
      setError(e.message || 'Something went wrong while resizing.');
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  const nameFor = (file, r) => toolFileName(file, 'resize-image', r.ext || outExt(r.format || outFormat));
  const downloadOne = (i) => {
    const r = results[i];
    if (r) downloadBlob(r.blob, nameFor(items[i].file, r));
  };
  const downloadAll = async () => {
    const z = results
      .map((r, i) => (r ? { name: nameFor(items[i].file, r), blob: r.blob } : null))
      .filter(Boolean);
    if (!z.length) return;
    const { zipFiles } = await import('../../../lib/zip');
    downloadBlob(await zipFiles(z), toolFileName(items[0]?.file, 'resize-image', 'zip'));
  };

  const buttonLabel = isSizeMode && !targetBytes
    ? 'Enter a target size'
    : `Resize ${isBatch ? `${items.length} images` : 'image'}`;

  const r0 = results[0];

  // One small format dropdown, reused by every mode — all 5 formats, always.
  const formatField = (
    <div>
      <span className="block mb-1 text-xs font-medium text-gray-600 dark:text-gray-300">Format</span>
      <select
        value={outFmt}
        onChange={(e) => { setOutFmt(e.target.value); markDirty(); }}
        className="w-full rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-900 dark:text-white text-sm p-2"
      >
        {OUTPUT_FORMATS.map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </select>
      {willFlattenAlpha && (
        <p className="mt-1 text-xs text-gray-400 dark:text-gray-500">
          {outFmt.toUpperCase()} can’t hold transparency — the cut-out background will be filled white. Pick PNG or WebP to keep it transparent.
        </p>
      )}
    </div>
  );

  const sidebar = (
    <>
      <section className="space-y-3">
        <h3 className="text-sm font-semibold text-gray-900 dark:text-white">
          Resize {isBatch && <span className="text-gray-400 font-normal">· {items.length} images</span>}
        </h3>

        <Segmented
          options={
            isBatch
              ? [
                  { value: 'filesize', label: 'File size' },
                  { value: 'percent', label: 'Percentage' },
                  { value: 'fit', label: 'Max size' },
                ]
              : [
                  { value: 'filesize', label: 'File size' },
                  { value: 'percent', label: 'Percentage' },
                  { value: 'dimensions', label: 'Dimensions' },
                ]
          }
          value={mode}
          onChange={(v) => { (isBatch ? setBatchMode : setSingleMode)(v); markDirty(); }}
        />

        {/* Dimensions (single) */}
        {!isBatch && singleMode === 'dimensions' && (
          <>
            {dimFields}
            <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
              <input type="checkbox" checked={lockAspect} onChange={(e) => setLockAspect(e.target.checked)} className="h-4 w-4 accent-purple-600" />
              Lock aspect ratio
            </label>
            <div className="flex flex-wrap gap-1.5">
              {SCALES.map((s) => (
                <button key={s} type="button" onClick={() => applyScale(s)} className={chip}>
                  {s === 1 ? 'Original' : `${s * 100}%`}
                </button>
              ))}
            </div>
          </>
        )}

        {/* Max size (batch) */}
        {isBatch && batchMode === 'fit' && (
          <>
            <div className="grid grid-cols-2 gap-2">
              <label className="text-xs">
                <span className="block mb-1 font-medium text-gray-600 dark:text-gray-300">Max width</span>
                <input type="number" min="1" value={fitW} onChange={(e) => { setFitW(Number(e.target.value) || 0); markDirty(); }} className={numField} />
              </label>
              <label className="text-xs">
                <span className="block mb-1 font-medium text-gray-600 dark:text-gray-300">Max height</span>
                <input type="number" min="1" value={fitH} onChange={(e) => { setFitH(Number(e.target.value) || 0); markDirty(); }} className={numField} />
              </label>
            </div>
            <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
              <input type="checkbox" checked={allowUpscale} onChange={(e) => { setAllowUpscale(e.target.checked); markDirty(); }} className="h-4 w-4 accent-purple-600" />
              Allow upscaling
            </label>
            <p className="text-xs text-gray-400 dark:text-gray-500">Each image fits inside this box, keeping its aspect ratio.</p>
          </>
        )}

        {/* Percentage */}
        {mode === 'percent' && (
          <>
            <RangeSlider label="Scale" value={percent} min={5} max={200} onChange={(v) => { setPercent(v); markDirty(); }} suffix="%" />
            {!isBatch && <p className="text-xs text-gray-400 dark:text-gray-500">Output: {singleOutDims.w} × {singleOutDims.h} px</p>}
          </>
        )}

        {/* File size */}
        {isSizeMode && (
          <div className="space-y-3">
            <div>
              <span className="block mb-1 text-xs font-medium text-gray-600 dark:text-gray-300">
                Target size{isBatch ? ' (per image)' : ''}
              </span>
              <div className="flex gap-2">
                <input type="number" min="1" placeholder="e.g. 50" value={targetValue} onChange={(e) => { setTargetValue(e.target.value); markDirty(); }} className={numField} />
                <select value={targetUnit} onChange={(e) => { setTargetUnit(e.target.value); markDirty(); }} className="rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-900 dark:text-white text-sm px-2">
                  <option>KB</option>
                  <option>MB</option>
                </select>
              </div>
            </div>
            {formatField}
            {!isBatch && (
              {dimFields}
            )}
            <label className="flex items-start gap-2 text-xs text-gray-600 dark:text-gray-300">
              <input type="checkbox" checked={allowResize} onChange={(e) => { setAllowResize(e.target.checked); markDirty(); }} className="mt-0.5 h-4 w-4 accent-purple-600" />
              <span>
                Scale the picture down to hit the target
                <span className="block text-gray-400 dark:text-gray-500">
                  Kicks in only when lowering quality alone can’t reach the size. Uncheck to keep the exact dimensions above.
                </span>
              </span>
            </label>
          </div>
        )}
      </section>

      {single && (
        <section className="space-y-3 pt-4 border-t border-gray-200 dark:border-gray-700">
          <span className="text-sm font-semibold text-gray-900 dark:text-white">Crop</span>
          {cropApplied ? (
            <div className="flex items-center flex-wrap gap-2 text-sm">
              <span className="text-gray-600 dark:text-gray-300">Cropped to {srcW} × {srcH}</span>
              <button type="button" onClick={startCrop} className="text-xs px-2 py-1 rounded bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600">Edit</button>
              <button type="button" onClick={removeCrop} className="text-xs px-2 py-1 rounded bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600">Remove</button>
            </div>
          ) : cropOn ? (
            <p className="text-xs text-gray-400 dark:text-gray-500">Drag the box on the image, then press <span className="font-medium text-purple-600 dark:text-purple-400">Apply crop</span>.</p>
          ) : (
            <button
              type="button"
              onClick={startCrop}
              className="w-full text-sm py-2 rounded-lg border border-dashed border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:border-purple-400 dark:hover:border-purple-500"
            >
              + Crop image
            </button>
          )}
          {cropOn && (
            <div className="flex flex-wrap gap-1.5">
              {ASPECTS.map((a) => (
                <button key={a.label} type="button" onClick={() => pickAspect(a.value)} className={cropAspect === a.value ? chipActive : chip}>
                  {a.label}
                </button>
              ))}
            </div>
          )}
        </section>
      )}

      {single && (
        <section className="space-y-3 pt-4 border-t border-gray-200 dark:border-gray-700">
          <label className="flex items-center justify-between">
            <span className="text-sm font-semibold text-gray-900 dark:text-white">Remove background</span>
            <button
              type="button"
              role="switch"
              aria-checked={bgRemove}
              disabled={bgBusy}
              onClick={toggleBg}
              className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors disabled:opacity-50 ${
                bgRemove ? 'bg-purple-600' : 'bg-gray-300 dark:bg-gray-600'
              }`}
            >
              <span className={`inline-block h-4 w-4 rounded-full bg-white transition-transform ${bgRemove ? 'translate-x-4' : 'translate-x-0.5'}`} />
            </button>
          </label>

          {bgBusy && (
            <div>
              <div className="h-1.5 rounded-full bg-gray-200 dark:bg-gray-700 overflow-hidden">
                <div className="h-full bg-purple-600 transition-all" style={{ width: `${Math.round(bgProgress * 100)}%` }} />
              </div>
              <p className="mt-1 text-xs text-gray-400 dark:text-gray-500">
                Cutting out the subject… {Math.round(bgProgress * 100)}%
              </p>
            </div>
          )}
          {bgError && <p className="text-xs text-red-600 dark:text-red-400">{bgError}</p>}

          {bgRemove && cutoutImg && (
            <div>
              <span className="block mb-1.5 text-xs font-medium text-gray-600 dark:text-gray-300">Background</span>
              <div className="flex flex-wrap items-center gap-2">
                {BG_SWATCHES.map((c) => (
                  <button
                    key={c}
                    type="button"
                    onClick={() => { setBgColor(c); markDirty(); }}
                    title={c === 'transparent' ? 'Transparent' : c}
                    className={`h-7 w-7 rounded-lg border-2 ${
                      bgColor === c ? 'border-purple-600' : 'border-gray-200 dark:border-gray-600'
                    } ${c === 'transparent' ? 'bg-checkered' : ''}`}
                    style={c === 'transparent' ? undefined : { backgroundColor: c }}
                  />
                ))}
                <label
                  className={`h-7 w-7 rounded-lg border-2 overflow-hidden cursor-pointer flex ${
                    !BG_SWATCHES.includes(bgColor) ? 'border-purple-600' : 'border-gray-200 dark:border-gray-600'
                  }`}
                  style={{ backgroundColor: BG_SWATCHES.includes(bgColor) ? '#888' : bgColor }}
                  title="Custom colour"
                >
                  <input
                    type="color"
                    value={BG_SWATCHES.includes(bgColor) ? '#888888' : bgColor}
                    onChange={(e) => { setBgColor(e.target.value); markDirty(); }}
                    className="opacity-0 w-full h-full cursor-pointer"
                  />
                </label>
              </div>
              {needsAlpha && (
                <p className="mt-1.5 text-xs text-gray-400 dark:text-gray-500">
                  {willFlattenAlpha
                    ? `Transparent → filled white for ${outFmt.toUpperCase()}.`
                    : `Transparent → saved as ${outFmt.toUpperCase()}.`}
                </p>
              )}
              <button
                type="button"
                onClick={() => setShowBrush(true)}
                className="mt-2 w-full text-xs font-medium py-2 rounded-lg bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600"
              >
                ✏️ Touch up edges (erase / restore)
              </button>
            </div>
          )}
        </section>
      )}

      {!isSizeMode && (
        <section className="space-y-4 pt-4 border-t border-gray-200 dark:border-gray-700">
          <h3 className="text-sm font-semibold text-gray-900 dark:text-white">Output</h3>
          {formatField}
          {showQuality && (
            <RangeSlider label="Quality" value={quality} min={10} max={100} onChange={(v) => { setQuality(v); markDirty(); }} suffix="%" />
          )}
        </section>
      )}

      <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300 pt-2">
        <input type="checkbox" checked={highQuality} onChange={(e) => { setHighQuality(e.target.checked); markDirty(); }} className="h-4 w-4 accent-purple-600" />
        High-quality downscaling
      </label>

      {error && <p className="text-sm text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-900/20 rounded-lg px-3 py-2">{error}</p>}
    </>
  );

  const footer = (
    <button
      type="button"
      onClick={run}
      disabled={!ready || cropOn}
      className="w-full py-3 rounded-xl font-semibold text-white bg-gradient-to-r from-purple-600 to-pink-600 hover:opacity-95 disabled:opacity-50 disabled:cursor-not-allowed transition-opacity flex items-center justify-center gap-2"
    >
      {buttonLabel}
    </button>
  );

  const resultTotal = results.reduce((s, r) => s + (r ? r.size : 0), 0);
  const doneCount = results.filter(Boolean).length;
  const backFromResult = () => markDirty();

  const resultView = (busy || anyResult) ? (
    <ResultScreen
      working={busy}
      done={anyResult}
      progress={progress && progress.total ? Math.round((progress.done / progress.total) * 100) : (busy ? 0 : null)}
      workingLabel="Resizing your images…"
      title={isBatch ? 'Your images are resized' : 'Your image is resized'}
      subtitle={isBatch
        ? `${doneCount} file${doneCount > 1 ? 's' : ''} · ${formatBytes(resultTotal)}`
        : r0 ? `${r0.width} × ${r0.height} · ${formatBytes(r0.size)}` : undefined}
      fileName={!isBatch && r0 && single ? nameFor(single.file, r0) : undefined}
      fileSize={!isBatch && r0 ? r0.size : undefined}
      downloadLabel={isBatch ? 'Download all (ZIP)' : undefined}
      onDownload={() => (isBatch ? downloadAll() : downloadBlob(results[0].blob, nameFor(single.file, results[0])))}
      onBack={backFromResult}
      backLabel="Back to settings"
      extra={isBatch ? (
        <div className="max-h-52 overflow-y-auto rounded-lg border border-gray-200 dark:border-gray-700 divide-y divide-gray-100 dark:divide-gray-700/60">
          {results.map((r, i) => (r ? (
            <div key={i} className="flex items-center justify-between gap-2 px-3 py-1.5 text-xs">
              <span className="truncate text-gray-600 dark:text-gray-300">{nameFor(items[i].file, r)}</span>
              <button type="button" onClick={() => downloadOne(i)} className="shrink-0 text-purple-600 dark:text-purple-400 hover:underline">
                {formatBytes(r.size)} · save
              </button>
            </div>
          ) : null))}
        </div>
      ) : (r0 && r0.format !== 'pdf' ? (
        <OpenInTool getImage={() => results[0].blob} exclude={['resize-image']} />
      ) : null)}
    />
  ) : null;

  // The Back button normally routes through ToolWorkspace, but the single-image
  // editor below renders its own layout instead of <ToolWorkspace> — wire the
  // same "Back returns to the upload screen" behaviour here too.
  const registerBack = useContext(ToolBackContext);
  useEffect(() => {
    const back = (busy || anyResult) ? backFromResult : reset;
    registerBack(items.length ? back : null);
    return () => registerBack(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items.length, busy, anyResult, registerBack]);

  const tabBtn = (id, label) => (
    <button
      type="button"
      onClick={() => setActiveTab(id)}
      className={`px-4 py-2.5 text-sm font-semibold border-b-2 transition-colors ${
        activeTab === id
          ? 'border-blue-600 text-blue-600 dark:text-blue-400'
          : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200'
      }`}
    >
      {label}
    </button>
  );

  // Dedicated single-image editing layout: canvas card + a tabbed panel
  // (Download / Tools) on the right. Batch mode, the empty dropzone, and the
  // result/download screen all still go through <ToolWorkspace> below, so
  // this only changes what you see once a single image is loaded.
  if (single && !busy && !anyResult) {
    return (
      <div className="grid lg:grid-cols-[minmax(0,1fr)_340px] gap-6 items-start">
        <input ref={addInputRef} type="file" accept="image/*" multiple className="hidden" onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }} />

        <div className="min-w-0 rounded-2xl border border-gray-200/70 dark:border-gray-700/60 bg-white dark:bg-gray-800 p-4 md:p-6">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
            <div className="min-w-0 flex items-center gap-2 text-sm">
              <span className="font-medium text-gray-900 dark:text-white truncate max-w-[12rem]">{single.file.name}</span>
              <span className="text-gray-400">·</span>
              <span className="rounded-md bg-gray-100 dark:bg-gray-700 px-1.5 py-0.5 text-gray-600 dark:text-gray-300">{natW} × {natH}</span>
              <svg className="h-4 w-4 text-gray-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M13 5l7 7-7 7M5 12h15" />
              </svg>
              <span className="rounded-md bg-blue-100 dark:bg-blue-900/40 px-1.5 py-0.5 text-blue-700 dark:text-blue-300 font-medium">
                {singleOutDims.w} × {singleOutDims.h}
              </span>
            </div>
            <div className="flex gap-2">
              <button type="button" onClick={() => addInputRef.current?.click()} className="text-sm px-3 py-1.5 rounded-lg bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600">Add images</button>
              <button type="button" onClick={reset} className="text-sm px-3 py-1.5 rounded-lg bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600">Start over</button>
            </div>
          </div>

          <div className="flex items-center gap-1.5 mb-2 flex-wrap">
            {cropOn ? (
              <>
                <button type="button" onClick={applyCrop} className="h-8 px-3 rounded-lg bg-blue-600 text-white text-sm font-medium hover:bg-blue-700">
                  Apply crop
                </button>
                <button type="button" onClick={cancelCrop} className="h-8 px-3 rounded-lg bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 text-sm hover:bg-gray-200 dark:hover:bg-gray-600">
                  Cancel
                </button>
                <span className="ml-1 text-xs text-gray-400 dark:text-gray-500">drag to set the area</span>
                <div className="flex w-full flex-wrap gap-1.5 pt-1">
                  {ASPECTS.map((a) => (
                    <button key={a.label} type="button" onClick={() => pickAspect(a.value)} className={cropAspect === a.value ? chipActive : chip}>
                      {a.label}
                    </button>
                  ))}
                </div>
              </>
            ) : (
              <>
                <IconBtn active={cropApplied} title="Crop" onClick={startCrop}>
                  <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.75}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 2v14a2 2 0 002 2h14M2 6h14a2 2 0 012 2v14" />
                  </svg>
                </IconBtn>
                <IconBtn title="Rotate left" onClick={() => rotate(-90)}>
                  <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.75}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M3 7v6h6M3 13a9 9 0 103-6.7L3 9" />
                  </svg>
                </IconBtn>
                <IconBtn title="Rotate right" onClick={() => rotate(90)}>
                  <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.75}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M21 7v6h-6M21 13a9 9 0 11-3-6.7L21 9" />
                  </svg>
                </IconBtn>
                {/* A labelled pill, not a bare icon — "remove background" has no
                    universally-recognised pictograph, so a hover-only tooltip
                    left people guessing what the icon did. */}
                <button
                  type="button"
                  title="Remove background"
                  onClick={toggleBg}
                  className={`h-8 px-2.5 hidden md:flex items-center gap-1.5 rounded-lg text-xs font-medium transition-colors ${
                    bgRemove
                      ? 'bg-blue-600 text-white'
                      : 'bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-600'
                  }`}
                >
                  <svg className="h-4 w-4 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.75}>
                    <rect x="3" y="4" width="18" height="16" rx="2" />
                    <circle cx="12" cy="12" r="4" strokeDasharray="2.5 2.5" />
                  </svg>
                  Remove BG
                </button>
                {(rotation !== 0 || cropApplied) && (
                  <button type="button" onClick={resetTransform} className="text-xs px-2 h-8 rounded-lg bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-600">Reset</button>
                )}
              </>
            )}
          </div>

          <div
            className={`rounded-xl flex items-center justify-center p-3 min-h-[200px] relative ${
              needsAlpha ? 'bg-checkered' : 'bg-gray-100 dark:bg-gray-900/50'
            }`}
          >
            {(busy || bgBusy) && (
              <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-white/70 dark:bg-gray-900/70 rounded-xl">
                <div className="w-10 h-10 border-4 border-t-purple-600 border-gray-300 dark:border-gray-600 rounded-full animate-spin" />
                {bgBusy && <p className="text-xs text-gray-500 dark:text-gray-400">Removing background… {Math.round(bgProgress * 100)}%</p>}
              </div>
            )}
            {cropOn && workUrl ? (
              <ReactCrop crop={crop} onChange={(_, p) => setCrop(p)} onComplete={(_, p) => setCompletedCrop(p)} aspect={cropAspect || undefined}>
                {/* react-image-crop's own CSS sets `max-height: inherit` on this
                    img with higher specificity than a Tailwind class can
                    reach, so the cap has to go through an inline style. */}
                <img
                  src={workUrl}
                  alt="Source"
                  className="max-w-full w-auto object-contain"
                  style={{ maxHeight: 260 }}
                />
              </ReactCrop>
            ) : croppedPreviewUrl ? (
              <img
                src={croppedPreviewUrl}
                alt="Cropped"
                title="Click to view larger"
                onClick={() => setPreview({ src: croppedPreviewUrl, caption: `${single.file.name} · cropped` })}
                className={`${PREVIEW_IMG} cursor-zoom-in`}
              />
            ) : (
              workUrl && (
                <img
                  src={workUrl}
                  alt="Original"
                  title="Click to view larger"
                  onClick={() => setPreview({ src: workUrl, caption: `${single.file.name} · ${natW} × ${natH}` })}
                  className={`${PREVIEW_IMG} cursor-zoom-in`}
                />
              )
            )}
          </div>

          <p className="mt-3 text-sm text-gray-500 dark:text-gray-400">
            {formatBytes(single.file.size)} · will export as {singleOutDims.w} × {singleOutDims.h}
          </p>

          <div className="mt-4 hidden border-t border-gray-200 pt-3 md:block dark:border-gray-700">
            <OpenInTool getImage={getCurrentImage} exclude={['resize-image']} heading="Or send this image to" editing />
          </div>
        </div>

        <aside className="lg:sticky lg:top-24 rounded-2xl border border-gray-200/70 dark:border-gray-700/60 bg-white dark:bg-gray-800 flex flex-col overflow-hidden lg:max-h-[calc(100vh-7rem)]">
          <div className="flex border-b border-gray-200 dark:border-gray-700 px-2">
            {tabBtn('download', 'Download')}
            {tabBtn('tools', 'Tools')}
          </div>

          <div className="flex-1 lg:overflow-y-auto p-4 space-y-4">
            {activeTab === 'download' ? (
              <>
                <section className="space-y-3">
                  <h3 className="text-sm font-semibold text-gray-900 dark:text-white">Resize</h3>
                  <Segmented
                    options={[
                      { value: 'filesize', label: 'File size' },
                      { value: 'percent', label: 'Percentage' },
                      { value: 'dimensions', label: 'Dimensions' },
                    ]}
                    value={singleMode}
                    onChange={(v) => { setSingleMode(v); markDirty(); }}
                    accent="blue"
                  />

                  {singleMode === 'dimensions' && (
                    <>
                      {dimFields}
                      <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
                        <input type="checkbox" checked={lockAspect} onChange={(e) => setLockAspect(e.target.checked)} className="h-4 w-4 accent-blue-600" />
                        Lock aspect ratio
                      </label>
                      <div className="flex flex-wrap gap-1.5">
                        {SCALES.map((s) => (
                          <button key={s} type="button" onClick={() => applyScale(s)} className={chip}>
                            {s === 1 ? 'Original' : `${s * 100}%`}
                          </button>
                        ))}
                      </div>
                    </>
                  )}

                  {singleMode === 'percent' && (
                    <>
                      <RangeSlider label="Scale" value={percent} min={5} max={200} onChange={(v) => { setPercent(v); markDirty(); }} suffix="%" accent="blue" />
                      <p className="text-xs text-gray-400 dark:text-gray-500">Output: {singleOutDims.w} × {singleOutDims.h} px</p>
                    </>
                  )}

                  {isSizeMode && (
                    <div className="space-y-3">
                      <div>
                        <span className="block mb-1 text-xs font-medium text-gray-600 dark:text-gray-300">Target size</span>
                        <div className="flex gap-2">
                          <input type="number" min="1" placeholder="e.g. 50" value={targetValue} onChange={(e) => { setTargetValue(e.target.value); markDirty(); }} className={numField} />
                          <select value={targetUnit} onChange={(e) => { setTargetUnit(e.target.value); markDirty(); }} className="rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-900 dark:text-white text-sm px-2">
                            <option>KB</option>
                            <option>MB</option>
                          </select>
                        </div>
                      </div>
                      {formatField}
                      {/* optional fine-tuning — desktop only, the defaults suit phones */}
                      <div className="hidden space-y-3 md:block">{dimFields}</div>
                      <label className="hidden items-start gap-2 text-xs text-gray-600 md:flex dark:text-gray-300">
                        <input type="checkbox" checked={allowResize} onChange={(e) => { setAllowResize(e.target.checked); markDirty(); }} className="mt-0.5 h-4 w-4 accent-blue-600" />
                        <span>
                          Scale the picture down to hit the target
                          <span className="block text-gray-400 dark:text-gray-500">
                            Kicks in only when lowering quality alone can’t reach the size. Uncheck to keep the exact dimensions above.
                          </span>
                        </span>
                      </label>
                    </div>
                  )}
                </section>

                {!isSizeMode && (
                  <section className="space-y-3 pt-3 border-t border-gray-200 dark:border-gray-700">
                    <h3 className="text-sm font-semibold text-gray-900 dark:text-white">Output</h3>
                    {formatField}
                    {showQuality && (
                      <RangeSlider label="Quality" value={quality} min={10} max={100} onChange={(v) => { setQuality(v); markDirty(); }} suffix="%" accent="blue" />
                    )}
                  </section>
                )}

                <label className="hidden items-center gap-2 pt-2 text-sm text-gray-700 md:flex dark:text-gray-300">
                  <input type="checkbox" checked={highQuality} onChange={(e) => { setHighQuality(e.target.checked); markDirty(); }} className="h-4 w-4 accent-blue-600" />
                  High-quality downscaling
                </label>

                {error && <p className="text-sm text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-900/20 rounded-lg px-3 py-2">{error}</p>}
              </>
            ) : (
              <>
                <section className="space-y-3">
                  <span className="text-sm font-semibold text-gray-900 dark:text-white">Crop</span>
                  {cropApplied ? (
                    <div className="flex items-center flex-wrap gap-2 text-sm">
                      <span className="text-gray-600 dark:text-gray-300">Cropped to {srcW} × {srcH}</span>
                      <button type="button" onClick={startCrop} className="text-xs px-2 py-1 rounded bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600">Edit</button>
                      <button type="button" onClick={removeCrop} className="text-xs px-2 py-1 rounded bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600">Remove</button>
                    </div>
                  ) : cropOn ? (
                    <p className="text-xs text-gray-400 dark:text-gray-500">Drag the box on the image, then press <span className="font-medium text-blue-600 dark:text-blue-400">Apply crop</span>.</p>
                  ) : (
                    <button
                      type="button"
                      onClick={startCrop}
                      className="w-full text-sm py-2 rounded-lg border border-dashed border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:border-blue-400 dark:hover:border-blue-500"
                    >
                      + Crop image
                    </button>
                  )}
                  {cropOn && (
                    <div className="flex flex-wrap gap-1.5">
                      {ASPECTS.map((a) => (
                        <button key={a.label} type="button" onClick={() => pickAspect(a.value)} className={cropAspect === a.value ? chipActive : chip}>
                          {a.label}
                        </button>
                      ))}
                    </div>
                  )}
                </section>

                <section className="space-y-3 pt-3 border-t border-gray-200 dark:border-gray-700">
                  <label className="flex items-center justify-between">
                    <span className="text-sm font-semibold text-gray-900 dark:text-white">Remove background</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={bgRemove}
                      disabled={bgBusy}
                      onClick={toggleBg}
                      className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors disabled:opacity-50 ${
                        bgRemove ? 'bg-blue-600' : 'bg-gray-300 dark:bg-gray-600'
                      }`}
                    >
                      <span className={`inline-block h-4 w-4 rounded-full bg-white transition-transform ${bgRemove ? 'translate-x-4' : 'translate-x-0.5'}`} />
                    </button>
                  </label>

                  {bgBusy && (
                    <div>
                      <div className="h-1.5 rounded-full bg-gray-200 dark:bg-gray-700 overflow-hidden">
                        <div className="h-full bg-blue-600 transition-all" style={{ width: `${Math.round(bgProgress * 100)}%` }} />
                      </div>
                      <p className="mt-1 text-xs text-gray-400 dark:text-gray-500">
                        Cutting out the subject… {Math.round(bgProgress * 100)}%
                      </p>
                    </div>
                  )}
                  {bgError && <p className="text-xs text-red-600 dark:text-red-400">{bgError}</p>}

                  {bgRemove && cutoutImg && (
                    <div>
                      <span className="block mb-1.5 text-xs font-medium text-gray-600 dark:text-gray-300">Background</span>
                      <div className="flex flex-wrap items-center gap-2">
                        {BG_SWATCHES.map((c) => (
                          <button
                            key={c}
                            type="button"
                            onClick={() => { setBgColor(c); markDirty(); }}
                            title={c === 'transparent' ? 'Transparent' : c}
                            className={`h-7 w-7 rounded-lg border-2 ${
                              bgColor === c ? 'border-blue-600' : 'border-gray-200 dark:border-gray-600'
                            } ${c === 'transparent' ? 'bg-checkered' : ''}`}
                            style={c === 'transparent' ? undefined : { backgroundColor: c }}
                          />
                        ))}
                        <label
                          className={`h-7 w-7 rounded-lg border-2 overflow-hidden cursor-pointer flex ${
                            !BG_SWATCHES.includes(bgColor) ? 'border-blue-600' : 'border-gray-200 dark:border-gray-600'
                          }`}
                          style={{ backgroundColor: BG_SWATCHES.includes(bgColor) ? '#888' : bgColor }}
                          title="Custom colour"
                        >
                          <input
                            type="color"
                            value={BG_SWATCHES.includes(bgColor) ? '#888888' : bgColor}
                            onChange={(e) => { setBgColor(e.target.value); markDirty(); }}
                            className="opacity-0 w-full h-full cursor-pointer"
                          />
                        </label>
                      </div>
                      {needsAlpha && (
                        <p className="mt-1.5 text-xs text-gray-400 dark:text-gray-500">
                          {willFlattenAlpha
                            ? `Transparent → filled white for ${outFmt.toUpperCase()}.`
                            : `Transparent → saved as ${outFmt.toUpperCase()}.`}
                        </p>
                      )}
                      <button
                        type="button"
                        onClick={() => setShowBrush(true)}
                        className="mt-2 w-full text-xs font-medium py-2 rounded-lg bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600"
                      >
                        ✏️ Touch up edges (erase / restore)
                      </button>
                    </div>
                  )}
                </section>
              </>
            )}
          </div>

          <div className="p-4 border-t border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800">
            <button
              type="button"
              onClick={run}
              disabled={!ready || cropOn}
              className="w-full py-3 rounded-xl font-semibold text-white bg-gradient-to-r from-blue-600 to-cyan-500 hover:opacity-95 disabled:opacity-50 disabled:cursor-not-allowed transition-opacity flex items-center justify-center gap-2"
            >
              {buttonLabel}
            </button>
          </div>
        </aside>

        {preview && <Lightbox src={preview.src} caption={preview.caption} onClose={() => setPreview(null)} />}

        {showBrush && cutoutImg && single?.img && (
          <MatteBrush
            original={single.img}
            cutout={cutoutImg}
            onApply={(img) => { setCutoutImg(img); setShowBrush(false); markDirty(); }}
            onClose={() => setShowBrush(false)}
          />
        )}
      </div>
    );
  }

  // Batch editing layout — the same look as the single-image screen above:
  // the images on the left (each can still be cropped, removed or saved on
  // its own) and one settings panel on the right that applies to all of them.
  if (isBatch && !busy && !anyResult) {
    const totalIn = items.reduce((sum, it) => sum + it.file.size, 0);
    return (
      <div className="grid lg:grid-cols-[minmax(0,1fr)_340px] gap-6 items-start">
        <input ref={addInputRef} type="file" accept="image/*" multiple className="hidden" onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }} />

        <div className="min-w-0 rounded-2xl border border-gray-200/70 dark:border-gray-700/60 bg-white dark:bg-gray-800 p-4 md:p-6">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
            <div className="min-w-0 flex items-center gap-2 text-sm">
              <span className="font-medium text-gray-900 dark:text-white">{items.length} images</span>
              <span className="text-gray-400">·</span>
              <span className="rounded-md bg-gray-100 dark:bg-gray-700 px-1.5 py-0.5 text-gray-600 dark:text-gray-300">{formatBytes(totalIn)}</span>
            </div>
            <div className="flex gap-2">
              <button type="button" onClick={() => addInputRef.current?.click()} className="text-sm px-3 py-1.5 rounded-lg bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600">Add images</button>
              <button type="button" onClick={reset} className="text-sm px-3 py-1.5 rounded-lg bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600">Start over</button>
            </div>
          </div>

          <div className="rounded-xl bg-gray-100 dark:bg-gray-900/50 p-3">
            <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-3">
              {items.map((it, i) => (
                <BatchCard
                  key={it.id}
                  item={it}
                  result={results[i]}
                  onRemove={() => removeItem(it.id)}
                  onDownload={() => downloadOne(i)}
                  onCrop={() => setCropModalId(it.id)}
                  onPreview={(src, caption) => setPreview({ src, caption })}
                />
              ))}
            </div>
          </div>

          <p className="mt-3 text-sm text-gray-500 dark:text-gray-400">
            The settings on the right apply to every image. Click an image to see it large, or use its crop button to crop just that one.
          </p>
        </div>

        <aside className="lg:sticky lg:top-24 rounded-2xl border border-gray-200/70 dark:border-gray-700/60 bg-white dark:bg-gray-800 flex flex-col overflow-hidden lg:max-h-[calc(100vh-7rem)]">
          <div className="flex border-b border-gray-200 dark:border-gray-700 px-2">
            <span className="px-4 py-2.5 text-sm font-semibold border-b-2 border-blue-600 text-blue-600 dark:text-blue-400">
              Resize all · {items.length}
            </span>
          </div>

          <div className="flex-1 lg:overflow-y-auto p-4 space-y-4">
            <section className="space-y-3">
              <h3 className="text-sm font-semibold text-gray-900 dark:text-white">Resize</h3>
              <Segmented
                options={[
                  { value: 'filesize', label: 'File size' },
                  { value: 'percent', label: 'Percentage' },
                  { value: 'fit', label: 'Max size' },
                ]}
                value={batchMode}
                onChange={(v) => { setBatchMode(v); markDirty(); }}
                accent="blue"
              />

              {batchMode === 'fit' && (
                <>
                  <div className="grid grid-cols-2 gap-2">
                    <label className="text-xs">
                      <span className="block mb-1 font-medium text-gray-600 dark:text-gray-300">Max width (px)</span>
                      <input type="number" min="1" value={fitW} onChange={(e) => { setFitW(Number(e.target.value) || 0); markDirty(); }} className={numField} />
                    </label>
                    <label className="text-xs">
                      <span className="block mb-1 font-medium text-gray-600 dark:text-gray-300">Max height (px)</span>
                      <input type="number" min="1" value={fitH} onChange={(e) => { setFitH(Number(e.target.value) || 0); markDirty(); }} className={numField} />
                    </label>
                  </div>
                  <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
                    <input type="checkbox" checked={allowUpscale} onChange={(e) => { setAllowUpscale(e.target.checked); markDirty(); }} className="h-4 w-4 accent-blue-600" />
                    Allow upscaling
                  </label>
                  <p className="text-xs text-gray-400 dark:text-gray-500">Each image fits inside this box, keeping its aspect ratio.</p>
                </>
              )}

              {batchMode === 'percent' && (
                <RangeSlider label="Scale" value={percent} min={5} max={200} onChange={(v) => { setPercent(v); markDirty(); }} suffix="%" accent="blue" />
              )}

              {batchMode === 'filesize' && (
                <div className="space-y-3">
                  <div>
                    <span className="block mb-1 text-xs font-medium text-gray-600 dark:text-gray-300">Target size (per image)</span>
                    <div className="flex gap-2">
                      <input type="number" min="1" placeholder="e.g. 50" value={targetValue} onChange={(e) => { setTargetValue(e.target.value); markDirty(); }} className={numField} />
                      <select value={targetUnit} onChange={(e) => { setTargetUnit(e.target.value); markDirty(); }} className="rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-900 dark:text-white text-sm px-2">
                        <option>KB</option>
                        <option>MB</option>
                      </select>
                    </div>
                  </div>
                  {formatField}
                  <label className="flex items-start gap-2 text-xs text-gray-600 dark:text-gray-300">
                    <input type="checkbox" checked={allowResize} onChange={(e) => { setAllowResize(e.target.checked); markDirty(); }} className="mt-0.5 h-4 w-4 accent-blue-600" />
                    <span>
                      Scale pictures down to hit the target
                      <span className="block text-gray-400 dark:text-gray-500">
                        Kicks in only when lowering quality alone can’t reach the size.
                      </span>
                    </span>
                  </label>
                </div>
              )}
            </section>

            {batchMode !== 'filesize' && (
              <section className="space-y-3 pt-3 border-t border-gray-200 dark:border-gray-700">
                <h3 className="text-sm font-semibold text-gray-900 dark:text-white">Output</h3>
                {formatField}
                {showQuality && (
                  <RangeSlider label="Quality" value={quality} min={10} max={100} onChange={(v) => { setQuality(v); markDirty(); }} suffix="%" accent="blue" />
                )}
              </section>
            )}

            <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300 pt-2">
              <input type="checkbox" checked={highQuality} onChange={(e) => { setHighQuality(e.target.checked); markDirty(); }} className="h-4 w-4 accent-blue-600" />
              High-quality downscaling
            </label>

            {error && <p className="text-sm text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-900/20 rounded-lg px-3 py-2">{error}</p>}
          </div>

          <div className="p-4 border-t border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800">
            <button
              type="button"
              onClick={run}
              disabled={!ready}
              className="w-full py-3 rounded-xl font-semibold text-white bg-gradient-to-r from-blue-600 to-cyan-500 hover:opacity-95 disabled:opacity-50 disabled:cursor-not-allowed transition-opacity flex items-center justify-center gap-2"
            >
              {buttonLabel}
            </button>
          </div>
        </aside>

        {preview && <Lightbox src={preview.src} caption={preview.caption} onClose={() => setPreview(null)} />}

        {cropModalId != null && (() => {
          const it = items.find((x) => x.id === cropModalId);
          return it ? (
            <CropModal
              file={it.file}
              naturalWidth={it.w}
              naturalHeight={it.h}
              initialRect={it.cropRect}
              title={`Crop · ${it.file.name}`}
              onApply={(rect) => setItemCrop(it.id, rect)}
              onClose={() => setCropModalId(null)}
            />
          ) : null;
        })()}
      </div>
    );
  }

  return (
    <ToolWorkspace
      file={items[0]?.file || null}
      accept="image/*"
      multiple
      formats="JPG · PNG · WebP · GIF · SVG — select one or many"
      dropTitle="Drop images to resize"
      dropHint="one or many · or click to browse"
      onFiles={(fs) => addFiles(fs)}
      onBack={(busy || anyResult) ? backFromResult : reset}
      sidebar={sidebar}
      footer={footer}
      result={resultView}
    >
      <input ref={addInputRef} type="file" accept="image/*" multiple className="hidden" onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }} />

      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <p className="text-sm font-medium text-gray-900 dark:text-white">{items.length} images</p>
        <div className="flex gap-2">
          <button type="button" onClick={() => addInputRef.current?.click()} className="text-sm px-3 py-1.5 rounded-lg bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600">Add images</button>
          <button type="button" onClick={reset} className="text-sm px-3 py-1.5 rounded-lg bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600">Start over</button>
        </div>
      </div>

      {/* Single-image editing has its own layout above (see the early return
          for the `single` case) — this grid is reached only in batch mode. */}
      <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
        {items.map((it, i) => (
          <BatchCard
            key={it.id}
            item={it}
            result={results[i]}
            onRemove={() => removeItem(it.id)}
            onDownload={() => downloadOne(i)}
            onCrop={() => setCropModalId(it.id)}
          />
        ))}
      </div>

      {cropModalId != null && (() => {
        const it = items.find((x) => x.id === cropModalId);
        return it ? (
          <CropModal
            file={it.file}
            naturalWidth={it.w}
            naturalHeight={it.h}
            initialRect={it.cropRect}
            title={`Crop · ${it.file.name}`}
            onApply={(rect) => setItemCrop(it.id, rect)}
            onClose={() => setCropModalId(null)}
          />
        ) : null;
      })()}
    </ToolWorkspace>
  );
};

export default ImageResize;
