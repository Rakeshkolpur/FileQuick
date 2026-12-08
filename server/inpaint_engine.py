"""
AI inpainting for Remove Watermark ("High quality" mode): LaMa (big-lama,
Apache-2.0, https://github.com/advimman/lama) exported to ONNX by Carve
(https://huggingface.co/Carve/LaMa-ONNX, lama_fp32.onnx, fixed 512 x 512).

The browser cuts the photo into small crops around each marked area and sends
one crop + its mask at a time, so this only ever sees a few hundred pixels:
the crop is scaled to 512 x 512, LaMa repaints the masked part, the result is
scaled back and ONLY the masked pixels are replaced — everything else in the
crop comes back untouched.

The model (208 MB) is not in git (GitHub's 100 MB file limit); the Dockerfile
downloads it at build time and checks its SHA-256 (see fetch_inpaint_model.py).
"""
import os
import threading

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
MODEL_PATH = os.path.join(HERE, "models", "lama_fp32.onnx")
SIZE = 512

try:
    import cv2  # resize / dilate / feather
except Exception:  # pragma: no cover
    cv2 = None

try:
    import onnxruntime as ort
except Exception:  # pragma: no cover
    ort = None

_session = None
_lock = threading.Lock()


def available():
    return bool(cv2 is not None and ort is not None and os.path.isfile(MODEL_PATH))


def _get_session():
    global _session
    with _lock:
        if _session is None:
            so = ort.SessionOptions()
            # 2 vCPUs on the VM; 2 threads measured fastest (4 was slower)
            so.intra_op_num_threads = int(os.environ.get("FQ_INPAINT_THREADS", "2"))
            so.inter_op_num_threads = 1
            _session = ort.InferenceSession(MODEL_PATH, so, providers=["CPUExecutionProvider"])
        return _session


def inpaint(image_bgr, mask):
    """
    image_bgr: HxWx3 uint8. mask: HxW uint8, >127 = repaint.
    Returns HxWx3 uint8 with only the masked area changed.
    """
    h, w = image_bgr.shape[:2]
    hole = mask > 127
    if not hole.any():
        return image_bgr
    # Grow the hole a little: watermark edges are anti-aliased / have a glow,
    # and a hairline left at the border shows up as a faint outline.
    grow = max(1, round(max(h, w) / 300))
    hole_u8 = cv2.dilate(hole.astype(np.uint8) * 255, np.ones((2 * grow + 1, 2 * grow + 1), np.uint8))

    rgb = cv2.cvtColor(image_bgr, cv2.COLOR_BGR2RGB)
    interp = cv2.INTER_AREA if max(h, w) > SIZE else cv2.INTER_CUBIC
    x = cv2.resize(rgb, (SIZE, SIZE), interpolation=interp).astype(np.float32) / 255.0
    m = (cv2.resize(hole_u8, (SIZE, SIZE), interpolation=cv2.INTER_LINEAR) > 0).astype(np.float32)
    x = x * (1.0 - m[:, :, None])  # LaMa expects the hole blanked out

    out = _get_session().run(None, {
        "image": x.transpose(2, 0, 1)[None],
        "mask": m[None, None],
    })[0][0].transpose(1, 2, 0)
    out = np.clip(out, 0, 255).astype(np.uint8)
    out = cv2.resize(out, (w, h), interpolation=cv2.INTER_CUBIC)
    out = cv2.cvtColor(out, cv2.COLOR_RGB2BGR)

    # soft 1-2 px edge so the patch blends in
    alpha = cv2.GaussianBlur(hole_u8.astype(np.float32) / 255.0, (0, 0), max(0.8, grow / 2))
    alpha = np.maximum(alpha, (hole_u8 > 0).astype(np.float32) * 0.999)[:, :, None]
    res = image_bgr.astype(np.float32) * (1 - alpha) + out.astype(np.float32) * alpha
    return np.clip(res + 0.5, 0, 255).astype(np.uint8)
