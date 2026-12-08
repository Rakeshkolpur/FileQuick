/**
 * Runs the in-browser watermark-removal model (MI-GAN, see aiInpaint.js) off
 * the main thread, so the page stays responsive and the progress keeps moving
 * while the AI works (a single pass can take a few seconds).
 *
 * Messages in:  { id, type: 'init', bytes, wasm }    → { id, ok: true }
 *               { id, type: 'run', img, msk, w, h }  → { id, out }
 * img: Uint8Array RGB planes (3·w·h), msk: Uint8Array (w·h) 0 = fill, 255 = keep.
 */
import * as ort from 'onnxruntime-web/wasm';
// the runtime's own files, served by us (its default relative lookup breaks
// once the bundler has moved the JS)
import wasmUrl from '../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm?url';
import mjsUrl from '../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs?url';

ort.env.wasm.wasmPaths = { wasm: wasmUrl, mjs: mjsUrl };
// threads need a cross-origin isolated page (COOP/COEP headers)
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;

let session = null;

self.onmessage = async (e) => {
  const { id, type } = e.data || {};
  try {
    if (type === 'init') {
      if (!session) {
        // the main thread loaded the runtime's wasm for us (works on file://)
        if (e.data.wasm) ort.env.wasm.wasmBinary = e.data.wasm;
        session = await ort.InferenceSession.create(e.data.bytes, {
          executionProviders: ['wasm'],
          graphOptimizationLevel: 'all',
        });
      }
      self.postMessage({ id, ok: true });
      return;
    }
    if (type === 'run') {
      const { img, msk, w, h } = e.data;
      const res = await session.run({
        image: new ort.Tensor('uint8', img, [1, 3, h, w]),
        mask: new ort.Tensor('uint8', msk, [1, 1, h, w]),
      });
      const out = res[session.outputNames[0]].data;
      const copy = new Uint8Array(out); // own buffer, so it can be transferred
      self.postMessage({ id, out: copy }, [copy.buffer]);
    }
  } catch (err) {
    self.postMessage({ id, error: (err && err.message) || String(err) });
  }
};
