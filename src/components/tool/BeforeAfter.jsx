import React, { useRef, useState } from 'react';
import { useFitSize } from './WatermarkEditor';

/**
 * Before / after compare: the "after" picture with the "before" one laid over
 * it, cut off at a line the user drags (mouse, touch or keyboard). Starts in
 * the middle.
 *
 * width/height (the picture's size) make it fit the page like the editor:
 * full width, at most ~65% of the screen height.
 */
const BeforeAfter = ({ before, after, width, height, alt = '', className = '' }) => {
  const [pos, setPos] = useState(50);
  const outerRef = useRef(null);
  const boxRef = useRef(null);
  const dragging = useRef(false);
  const disp = useFitSize(outerRef, width || 0, height || 0);
  const sized = width && height && disp.w;

  const moveTo = (clientX) => {
    const r = boxRef.current?.getBoundingClientRect();
    if (!r || !r.width) return;
    setPos(Math.min(100, Math.max(0, ((clientX - r.left) / r.width) * 100)));
  };

  return (
    <div ref={outerRef} className={`w-full flex justify-center ${className}`}>
      <div
        ref={boxRef}
        className="relative select-none overflow-hidden rounded-lg bg-gray-100 dark:bg-gray-900 touch-none cursor-ew-resize"
        style={sized ? { width: disp.w, height: disp.h } : { width: '100%' }}
        onPointerDown={(e) => { dragging.current = true; e.currentTarget.setPointerCapture?.(e.pointerId); moveTo(e.clientX); }}
        onPointerMove={(e) => { if (dragging.current) moveTo(e.clientX); }}
        onPointerUp={() => { dragging.current = false; }}
        onPointerCancel={() => { dragging.current = false; }}
      >
        <img src={after} alt={alt ? `${alt} — after` : 'After'} className={sized ? 'absolute inset-0 block w-full h-full pointer-events-none' : 'block w-full h-auto pointer-events-none'} draggable={false} />
        <img
          src={before}
          alt={alt ? `${alt} — before` : 'Before'}
          className="absolute inset-0 block w-full h-full pointer-events-none"
          style={{ clipPath: `inset(0 ${100 - pos}% 0 0)` }}
          draggable={false}
        />
        <div className="absolute inset-y-0 w-0.5 -translate-x-1/2 bg-white shadow-[0_0_0_1px_rgba(0,0,0,0.25)] pointer-events-none" style={{ left: `${pos}%` }} />
        <div
          role="slider"
          tabIndex={0}
          aria-label="Compare before and after"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(pos)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft') setPos((p) => Math.max(0, p - 5));
            if (e.key === 'ArrowRight') setPos((p) => Math.min(100, p + 5));
          }}
          className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 h-10 w-10 rounded-full bg-white text-gray-700 shadow-lg grid place-items-center text-sm font-bold focus:outline-none focus:ring-2 focus:ring-purple-500"
          style={{ left: `${pos}%` }}
        >
          ⇆
        </div>
        <span className="absolute left-2 top-2 rounded-md bg-black/60 px-2 py-0.5 text-[11px] font-semibold text-white pointer-events-none">Before</span>
        <span className="absolute right-2 top-2 rounded-md bg-black/60 px-2 py-0.5 text-[11px] font-semibold text-white pointer-events-none">After</span>
      </div>
    </div>
  );
};

export default BeforeAfter;
