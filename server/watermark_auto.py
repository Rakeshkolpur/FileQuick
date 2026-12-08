"""
Automatic watermark removal for photos.

    out, mask = clean(bgr, progress)   # (None, None) = no watermark found

    (= plan = find(bgr); out = remove(bgr, plan); then a strict second look)

1. FIND  boxes around watermarks with a detector (watermark_detect.py):
         Florence-2 (MIT) or, if installed, a YOLO watermark detector.
2. MEASURE  most watermarks are one colour (white / black) laid over the photo
         at ONE opacity: seen = (1 - a)·photo + a·colour.  Inside each box we
         estimate a per-pixel opacity against a "thin strokes removed"
         background (grey-level opening / closing).  Watermark pixels all share
         the same opacity, so they form a sharp peak in the histogram — that
         gives both the exact stroke mask and the opacity a0.
3. EXTEND  the same opacity is looked for along the text line (a word the
         detector only half-boxed) and, by template matching, across the whole
         photo (tiled watermarks).
4. REMOVE  see-through marks are un-blended: photo = (seen - a·colour)/(1 - a)
         — the real detail under the watermark comes back instead of being
         invented.  Near-opaque marks, the soft letter edges and anything the
         opacity model can't explain are repainted with LaMa (inpaint_engine),
         at about 1:1 scale so the fill stays sharp.
5. CHECK  every stroke blob must behave like an overlay (un-blending makes
         its edge vanish) and share the letters' stroke weight; weak
         detections only ever un-blend such verified strokes, so a photo
         without a watermark is left untouched.
"""
import threading

import cv2
import numpy as np

import inpaint_engine

WORK_SIDE = 1600        # measuring runs at most at this size
OPAQUE_ALPHA = 0.75     # above this, repaint instead of un-blend
TRUST = 0.45            # detector confidence needed to repaint without a clear measurement

_det = None
_det_lock = threading.Lock()


def _detector():
    global _det
    with _det_lock:
        if _det is None:
            import watermark_detect  # noqa: PLC0415
            _det = watermark_detect.load()
        return _det


def available():
    import watermark_detect  # noqa: PLC0415
    return inpaint_engine.available() and watermark_detect.available()


# ------------------------------------------------------------- measuring --

def _alpha_map(img, k, light):
    """Per-pixel opacity of a white (light) or black overlay against the
    image with strokes thinner than k removed. Returns (alpha, consistent)."""
    kern = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k))
    f = img.astype(np.float32)
    if light:
        bg = cv2.morphologyEx(img, cv2.MORPH_OPEN, kern).astype(np.float32)
        den = 255.0 - bg
    else:
        bg = cv2.morphologyEx(img, cv2.MORPH_CLOSE, kern).astype(np.float32)
        den = -bg
    valid = np.abs(den) >= 30
    a = np.where(valid, (f - bg) / np.where(valid, den, 1), 0)
    n = valid.sum(axis=2)
    mean = a.sum(axis=2) / np.maximum(n, 1)
    var = (np.where(valid, (a - mean[:, :, None]) ** 2, 0)).sum(axis=2) / np.maximum(n, 1)
    sd = np.sqrt(var)
    ok = (n >= 2) & (sd < 0.05) & (mean > 0.1) & (mean < 0.97)
    # brightness-only opacity: JPEG keeps colour at half resolution, so thin
    # strokes over strongly coloured areas read inconsistently per channel
    # while brightness stays exact
    y = f @ np.array([0.114, 0.587, 0.299], np.float32)
    yb = bg @ np.array([0.114, 0.587, 0.299], np.float32)
    yden = (255.0 - yb) if light else -yb
    yv = np.abs(yden) >= 25
    ya = np.where(yv, (y - yb) / np.where(yv, yden, 1), 0).astype(np.float32)
    colourful = (bg.max(axis=2) - bg.min(axis=2)) > 50
    return mean.astype(np.float32), ok, ya, colourful


def _peak(alpha, ok):
    """The opacity shared by many pixels (a0) and how clear that peak is."""
    vals = alpha[ok]
    if vals.size < 80:
        return None
    hist, edges = np.histogram(vals, bins=40, range=(0, 1))
    sm = np.convolve(hist, [1, 2, 1], 'same') / 4.0
    best = None
    for i in range(8, 38):  # a in [0.2, 0.95]
        if not (sm[i] >= sm[i - 1] and sm[i] >= sm[i + 1]) or sm[i] < 50:
            continue
        base = np.median(np.r_[sm[max(4, i - 8):i - 2], sm[i + 3:i + 9]]) + 1
        prom = sm[i] / base
        if prom > 1.6:
            score = prom * np.sqrt(sm[i])
            if best is None or score > best[0]:
                best = (score, float((edges[i] + edges[i + 1]) / 2), float(prom))
    return best


def _ks(side):
    return sorted({max(7, int(side * f)) | 1 for f in (0.012, 0.02, 0.034)})


def _measure(img, box, side):
    """Best (light, k, a0, prominence) for the watermark inside box."""
    x0, y0, x1, y1 = box
    roi = img[y0:y1, x0:x1]
    best = None
    for light in (True, False):
        for k in _ks(side):
            if k >= min(roi.shape[:2]):
                continue
            pk = _peak(*_alpha_map(roi, k, light)[:2])  # noqa: PLE1120
            if pk and (best is None or pk[0] > best[0]):
                best = (pk[0], light, k, pk[1], pk[2])
    return best


def _clean(mask, min_area):
    n, lab, st, _ = cv2.connectedComponentsWithStats(mask, 8)
    keep = np.zeros_like(mask)
    for i in range(1, n):
        if st[i, cv2.CC_STAT_AREA] >= min_area:
            keep[lab == i] = 255
    return keep, n


class _Maps:
    """Whole-image opacity maps, computed once per (light, k)."""

    def __init__(self, img):
        self.img = img
        self.cache = {}

    def get(self, light, k):
        key = (light, k)
        if key not in self.cache:
            self.cache[key] = _alpha_map(self.img, k, light)
        return self.cache[key]


def _strokes(maps3, a0, region, grow=2, min_area=15, shape=None):
    """Core (exact opacity) and full (core + soft edge) stroke masks in region.
    shape: optional mask the strokes must fall in (a copy's letter pattern)."""
    alpha, ok, ya, colourful = maps3
    x0, y0, x1, y1 = region
    a = alpha[y0:y1, x0:x1]
    yb = ya[y0:y1, x0:x1]
    # brightness-only readings are trusted only over strongly coloured
    # background (where JPEG's half-resolution colour breaks the per-channel test)
    core = (((ok[y0:y1, x0:x1]) & (np.abs(a - a0) < 0.09))
            | (colourful[y0:y1, x0:x1] & (np.abs(yb - a0) < 0.06))).astype(np.uint8) * 255
    if shape is not None:
        core &= shape
    core = cv2.morphologyEx(core, cv2.MORPH_OPEN, np.ones((2, 2), np.uint8))
    core, _ = _clean(core, min_area)
    # grow into neighbours that fit the same opacity more loosely (stroke
    # parts over very bright or strongly coloured background)
    fits = (np.abs(yb - a0) < 0.12).astype(np.uint8) * 255
    k3 = np.ones((3, 3), np.uint8)
    for _ in range(grow):
        nxt = cv2.dilate(core, k3) & fits | core
        if np.array_equal(nxt, core):
            break
        core = nxt
    near = cv2.dilate(core, np.ones((5, 5), np.uint8)) > 0
    edge = near & (yb > 0.04) & (yb < a0 + 0.12)
    # gaps inside a letter (a stroke crossing a very bright or busy patch):
    # close them, keeping only pixels that are brighter/darker like the overlay
    if grow:
        kc = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
        gaps = (cv2.morphologyEx(core, cv2.MORPH_CLOSE, kc) > 0) & (core == 0) & (yb > 0.12)
        edge |= gaps
    full = np.where(edge | (core > 0), 255, 0).astype(np.uint8)
    if shape is not None:
        full &= cv2.dilate(shape, np.ones((5, 5), np.uint8))
    return core, full


def _verify(roi, core, a0, light, cell=20):
    """Keep only stroke blobs that the overlay model really explains.

    A see-through mark lifts a letter by a0·(C - background) and un-blending
    puts it back level with its surroundings, so the letter's edge vanishes.
    A bright patch of the photo itself (cloud over a dark ridge, sunlit rock,
    pale cloth) keeps a clear edge after un-blending — that blob is dropped.
    """
    if not core.any():
        return core
    # judge small pieces: a letter that touches a bright patch of the photo
    # would otherwise be thrown out (or kept) together with it
    cut = core.copy()
    cut[::cell, :] = 0
    cut[:, ::cell] = 0
    n, lab, st, _ = cv2.connectedComponentsWithStats(cut, 4)
    if n <= 1:
        return core
    y = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY).astype(np.float32)
    C = 255.0 if light else 0.0
    un = (y - a0 * C) / (1 - a0)
    near = cv2.dilate(core, np.ones((3, 3), np.uint8)) > 0
    H, W = core.shape
    k7 = np.ones((7, 7), np.uint8)
    keep = np.zeros(n, bool)
    for i in range(1, n):
        x, yy, w, h, _ = st[i]
        x0, y0, x1, y1 = max(0, x - 6), max(0, yy - 6), min(W, x + w + 6), min(H, yy + h + 6)
        comp = lab[y0:y1, x0:x1] == i
        ring = (cv2.dilate(comp.astype(np.uint8), k7) > 0) & ~near[y0:y1, x0:x1]
        if ring.sum() < 8:
            keep[i] = True
            continue
        yr, ur = y[y0:y1, x0:x1], un[y0:y1, x0:x1]
        o, u, r = np.median(yr[comp]), np.median(ur[comp]), np.median(yr[ring])
        lift = abs(o - r)                        # how much the blob stands out now
        expect = a0 * abs(C - r)                 # how much an overlay would lift it
        keep[i] = lift >= 0.45 * expect and abs(u - r) <= max(6.0, 0.35 * lift)
    kept = np.where(keep[lab], 255, 0).astype(np.uint8)
    return cv2.dilate(kept, np.ones((3, 3), np.uint8)) & core   # heal the cut lines


def _same_width(core, frac=0.45):
    """Letters of one watermark share a stroke weight: drop slivers (a bright
    horizon line, twig highlights) much thinner than the typical stroke."""
    n, lab, st, _ = cv2.connectedComponentsWithStats(core, 8)
    if n <= 2:
        return core
    dt = cv2.distanceTransform((core > 0).astype(np.uint8), cv2.DIST_L2, 3)
    thick = np.zeros(n, np.float32)
    np.maximum.at(thick, lab.ravel(), dt.ravel())
    area = st[:, 4].astype(np.float64)
    order = np.argsort(thick[1:]) + 1
    cum = np.cumsum(area[order])
    typical = thick[order[np.searchsorted(cum, cum[-1] / 2)]]   # area-weighted median
    keep = thick >= frac * typical
    keep[0] = False
    return np.where(keep[lab], 255, 0).astype(np.uint8)


def _along_line(core, box, region):
    """Keep stroke blobs that belong to the boxed text line (chained sideways)."""
    rx0, ry0 = region[0], region[1]
    bx0, by0, bx1, by1 = box[0] - rx0, box[1] - ry0, box[2] - rx0, box[3] - ry0
    bh = by1 - by0
    n, lab, st, _ = cv2.connectedComponentsWithStats(core, 8)
    left, right = bx0, bx1
    taken = set()
    inside = [i for i in range(1, n)
              if st[i, 0] < bx1 and st[i, 0] + st[i, 2] > bx0 and st[i, 1] < by1 and st[i, 1] + st[i, 3] > by0]
    taken.update(inside)
    cand = [i for i in range(1, n) if i not in taken
            and st[i, 1] >= by0 - bh * 0.25 and st[i, 1] + st[i, 3] <= by1 + bh * 0.25 and st[i, 3] <= bh * 1.3]
    grown = True
    while grown:
        grown = False
        for i in cand:
            if i in taken:
                continue
            cx0, cx1 = st[i, 0], st[i, 0] + st[i, 2]
            if (cx1 <= left and left - cx1 <= bh) or (cx0 >= right and cx0 - right <= bh) or (cx0 < right and cx1 > left):
                taken.add(i)
                left, right = min(left, cx0), max(right, cx1)
                grown = True
    return np.isin(lab, list(taken)).astype(np.uint8) * 255 if taken else np.zeros_like(core)


def _repeats(alpha, ok, a0, tmpl_core, at, max_hits=60):
    """Other copies of a tiled watermark: match the stroke pattern of one copy
    against 'pixels with this opacity' over the whole picture."""
    th, tw = tmpl_core.shape
    h, w = alpha.shape
    if th < 16 or tw < 16 or tmpl_core.mean() < 255 * 0.03 or th * tw > 0.2 * h * w:
        return []
    ind = (ok & (np.abs(alpha - a0) < 0.1)).astype(np.float32)
    tmpl = (tmpl_core > 0).astype(np.float32)
    res = cv2.matchTemplate(ind, tmpl, cv2.TM_CCOEFF_NORMED)
    x, y = at
    res[max(0, y - th // 2):y + th // 2 + 1, max(0, x - tw // 2):x + tw // 2 + 1] = -1
    hits = []
    while len(hits) < max_hits:
        _, mv, _, (px, py) = cv2.minMaxLoc(res)
        if mv < 0.33:
            break
        res[max(0, py - th // 2):py + th // 2 + 1, max(0, px - tw // 2):px + tw // 2 + 1] = -1
        hits.append((px, py, px + tw, py + th))
    return hits


def _rough_strokes(img, box):
    """No clear opacity (coloured / textured mark): compare with a rough LaMa
    fill of the box and keep what differs colourlessly. None = use the box."""
    x0, y0, x1, y1 = box
    h, w = img.shape[:2]
    pad = int(max(x1 - x0, y1 - y0) * 0.35) + 16
    X0, Y0, X1, Y1 = max(0, x0 - pad), max(0, y0 - pad), min(w, x1 + pad), min(h, y1 + pad)
    m = np.zeros((Y1 - Y0, X1 - X0), np.uint8)
    m[y0 - Y0:y1 - Y0, x0 - X0:x1 - X0] = 255
    fill = inpaint_engine.inpaint(img[Y0:Y1, X0:X1], m)[y0 - Y0:y1 - Y0, x0 - X0:x1 - X0]
    d = img[y0:y1, x0:x1].astype(np.float32) - fill.astype(np.float32)
    lo, hi = d.min(axis=2), d.max(axis=2)
    spread = hi - lo
    pos = np.where(spread < np.maximum(14, 0.6 * lo), lo, 0)
    neg = np.where(spread < np.maximum(14, 0.6 * -hi), -hi, 0)
    pos = cv2.GaussianBlur(pos.astype(np.float32), (0, 0), 1.0)
    neg = cv2.GaussianBlur(neg.astype(np.float32), (0, 0), 1.0)
    r = neg if np.percentile(neg, 90) > 1.6 * np.percentile(pos, 90) else pos
    t = max(20.0, np.percentile(r, 97) * 0.5)
    mk = (r > t).astype(np.uint8) * 255
    mk = cv2.morphologyEx(mk, cv2.MORPH_OPEN, np.ones((2, 2), np.uint8))
    mk, _ = _clean(mk, 12)
    frac = mk.mean() / 255
    if frac < 0.02 or frac > 0.4:
        return None
    return mk


def find(bgr, progress=None, strict=False):
    """Work out where the watermark is and how to take it off.

    strict: second look at an already cleaned photo — only act on boxes that
    clearly measure as an overlay (never repaint a whole box on a guess)."""
    H, W = bgr.shape[:2]
    s = min(1.0, WORK_SIDE / max(H, W))
    img = cv2.resize(bgr, (round(W * s), round(H * s)), interpolation=cv2.INTER_AREA) if s < 1 else bgr
    h, w = img.shape[:2]
    side = max(h, w)
    if progress:
        progress(0.03, 'Finding the watermark…')
    boxes = _detector().boxes(cv2.cvtColor(img, cv2.COLOR_BGR2RGB))
    if progress:
        progress(0.2, 'Measuring the watermark…')

    alpha = np.zeros((h, w), np.float32)    # opacity to un-blend
    light_map = np.ones((h, w), np.uint8)   # 1 = white overlay, 0 = black
    paint = np.zeros((h, w), np.uint8)      # repaint with LaMa
    touch = np.zeros((h, w), np.uint8)      # thin edges: quick fill
    maps = _Maps(img)
    log = []
    known = []

    def add_unblend(full, core, region, a0, light):
        x0, y0, x1, y1 = region
        good = _same_width(_verify(img[y0:y1, x0:x1], core, a0, light))
        # strokes the overlay model can't explain (watermark over busy texture,
        # or bright bits of the photo) are repainted instead of un-blended
        rest = core & ~cv2.dilate(good, np.ones((5, 5), np.uint8))
        if trusted and rest.any():
            paint[y0:y1, x0:x1] |= cv2.dilate(rest, np.ones((5, 5), np.uint8))
        core = good
        if not core.any():
            return
        full = full & cv2.dilate(core, np.ones((9, 9), np.uint8))
        am = np.maximum(maps.get(light, kk)[2][y0:y1, x0:x1], 0)
        a = np.where(core > 0, a0, np.clip(am, 0, a0)) * (full > 0)
        sub = alpha[y0:y1, x0:x1]
        upd = a > sub
        sub[upd] = a[upd]
        light_map[y0:y1, x0:x1][upd] = 1 if light else 0
        # the soft letter edges never un-blend perfectly: touch up a thin ring
        ring = cv2.dilate(full, np.ones((5, 5), np.uint8)) & ~cv2.erode(core, np.ones((3, 3), np.uint8))
        touch[y0:y1, x0:x1] |= ring

    for b in boxes:
        # a confident detection may be repainted even where the overlay model
        # can't be measured; a weak one only where it clearly measures
        trusted = not strict and (b[4] if len(b) > 4 else 0.5) >= TRUST
        bw, bh = b[2] - b[0], b[3] - b[1]
        # pad each side by its own axis (a wide text box must not grow tall)
        px, py = 0.03 * bw + 0.1 * min(bw, bh) + 4, 0.1 * bh + 4
        box = (int(max(0, b[0] - px)), int(max(0, b[1] - py)), int(min(w, b[2] + px)), int(min(h, b[3] + py)))
        if box[2] - box[0] < 6 or box[3] - box[1] < 6:
            continue
        m = _measure(img, box, side)
        if not m and known:
            # same watermark as one already measured (tiled copies)? reuse it
            for light, kk, a0 in known:
                c0, _ = _strokes(maps.get(light, kk), a0, box, min_area=15)
                frac = c0.mean() / 255
                if 0.02 < frac < 0.5:
                    m = (0, light, kk, a0, 0)
                    break
        if not m and not trusted:
            log.append(('skip', box))
            continue
        if not m:
            rough = _rough_strokes(img, box)
            x0, y0, x1, y1 = box
            if rough is None:
                paint[y0:y1, x0:x1] = 255
                log.append(('box', box))
            else:
                paint[y0:y1, x0:x1] |= cv2.dilate(rough, np.ones((5, 5), np.uint8))
                log.append(('strokes', box))
            continue
        _, light, kk, a0, prom = m
        known.append((light, kk, a0))
        m3 = maps.get(light, kk)
        am, ok = m3[0], m3[1]
        # follow the text line sideways (the detector may have boxed half a word)
        x0, y0, x1, y1 = box
        bh = y1 - y0
        # only a flat box is a text LINE worth following; a tall box is a
        # rotated / stacked mark and widening it would sweep the whole photo
        flat = (x1 - x0) >= 2.5 * bh
        region = (max(0, int(x0 - 2 * bh)), y0, min(w, int(x1 + 2 * bh)), y1) if flat else box
        min_area = 15
        core, full = _strokes(m3, a0, region, min_area=min_area)
        line = _along_line(core, box, region)
        core &= line
        full &= cv2.dilate(line, np.ones((7, 7), np.uint8))
        if core.mean() / 255 < 0.003:
            log.append(('empty', box, a0))
            continue
        if a0 > OPAQUE_ALPHA:
            if not trusted:
                log.append(('skip-opaque', box))
                continue
            paint[region[1]:region[3], region[0]:region[2]] |= cv2.dilate(full, np.ones((5, 5), np.uint8))
        else:
            add_unblend(full, core, region, a0, light)
        tmpl = core[:, max(0, x0 - region[0]):x1 - region[0]]
        hits = _repeats(am, ok, a0, tmpl, (x0, y0))
        gate = cv2.dilate(tmpl, np.ones((7, 7), np.uint8))
        for hb in hits:
            g = gate[:hb[3] - hb[1], :hb[2] - hb[0]]
            hb = (hb[0], hb[1], hb[0] + g.shape[1], hb[1] + g.shape[0])
            hc, hf = _strokes(m3, a0, hb, min_area=min_area, shape=g)
            if a0 > OPAQUE_ALPHA:
                paint[hb[1]:hb[3], hb[0]:hb[2]] |= cv2.dilate(hf, np.ones((5, 5), np.uint8))
            else:
                add_unblend(hf, hc, hb, a0, light)
        log.append(('alpha', box, 'light' if light else 'dark', kk, round(a0, 2), round(prom, 1), 'repeats', len(hits)))

    if s < 1:
        alpha = cv2.resize(alpha, (W, H), interpolation=cv2.INTER_LINEAR)
        light_map = cv2.resize(light_map, (W, H), interpolation=cv2.INTER_NEAREST)
        paint = (cv2.resize(paint, (W, H), interpolation=cv2.INTER_LINEAR) > 64).astype(np.uint8) * 255
        touch = (cv2.resize(touch, (W, H), interpolation=cv2.INTER_LINEAR) > 64).astype(np.uint8) * 255
    touch[paint > 0] = 0
    return {'alpha': alpha, 'light': light_map, 'paint': paint, 'touch': touch, 'boxes': [[round(v / s) for v in b[:4]] for b in boxes], 'log': log}


def mask_of(plan):
    """One mask (255 = changed) for showing / editing the selection."""
    return np.where((plan['alpha'] > 0.02) | (plan['paint'] > 0) | (plan['touch'] > 0), 255, 0).astype(np.uint8)


# ---------------------------------------------------------------- removing --

def _tiles(mask, tile=512, overlap=128):
    h, w = mask.shape
    ys, xs = np.nonzero(mask)
    if not len(xs):
        return []
    bx0, by0 = max(0, xs.min() - 32), max(0, ys.min() - 32)
    bx1, by1 = min(w, xs.max() + 33), min(h, ys.max() + 33)
    out = []
    step = tile - overlap
    y = by0
    while True:
        ty1 = min(h, y + tile)
        ty0 = max(0, ty1 - tile)
        x = bx0
        while True:
            tx1 = min(w, x + tile)
            tx0 = max(0, tx1 - tile)
            if mask[ty0:ty1, tx0:tx1].any():
                out.append((tx0, ty0, tx1, ty1))
            if tx1 >= bx1:
                break
            x += step
        if ty1 >= by1:
            break
        y += step
    return out


def unblend(bgr, alpha, light):
    a = np.clip(alpha, 0, 0.9)[:, :, None]
    if not (a > 0.02).any():
        return bgr.copy()
    a = cv2.GaussianBlur(a[:, :, 0], (0, 0), 0.6)[:, :, None]
    f = bgr.astype(np.float32)
    col = np.where(light[:, :, None] > 0, 255.0, 0.0)
    out = (f - a * col) / (1 - a)
    return np.clip(out + 0.5, 0, 255).astype(np.uint8)


def repaint(bgr, mask, progress=None, start=0.0, span=1.0, tile=None):
    """LaMa on the masked pixels, crop by crop (about 1:1 scale by default)."""
    H, W = bgr.shape[:2]
    tile = tile or int(max(512, min(1024, max(H, W) / 3)))
    crops = _tiles(mask, tile=tile, overlap=tile // 4)
    out = bgr.copy()
    for i, (x0, y0, x1, y1) in enumerate(crops):
        if progress:
            progress(start + span * i / max(1, len(crops)), f'Cleaning up… {i + 1} of {len(crops)}')
        out[y0:y1, x0:x1] = inpaint_engine.inpaint(out[y0:y1, x0:x1], mask[y0:y1, x0:x1])
    return out


def remove(bgr, plan, progress=None, start=0.3, span=0.68):
    out = unblend(bgr, plan['alpha'], plan['light'])
    hole = plan['paint'] | plan['touch']
    if hole.any():
        # one LaMa pass for strokes + soft edges; LaMa runs at 512 inside, so
        # crops a bit bigger than that keep it sharp without many runs
        H, W = out.shape[:2]
        out = repaint(out, hole, progress, start, span, tile=int(max(640, min(1024, max(H, W) / 2))))
    return out


def clean(bgr, progress=None):
    """find -> remove -> look again at the result and fix what's left.
    Returns (cleaned, mask) or (None, None) when there's no watermark."""
    plan = find(bgr, progress)
    mask = mask_of(plan)
    if not mask.any():
        return None, None
    out = remove(bgr, plan, progress, 0.3, 0.55)
    if progress:
        progress(0.86, 'Checking for leftovers…')
    plan2 = find(out, strict=True)
    m2 = mask_of(plan2)
    if m2.any():
        out = remove(out, plan2, progress, 0.88, 0.1)
        mask |= m2
    return out, mask
