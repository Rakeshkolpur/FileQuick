"""
Find watermarks in a photo with Microsoft Florence-2 (MIT licence), run with
plain onnxruntime — no torch / transformers needed on the server.

    det = WatermarkDetector('/app/models/florence2')
    boxes = det.locate(rgb_uint8_array, 'watermark')   # [(x0, y0, x1, y1), ...]

Model files (onnx-community/Florence-2-base-ft) are fetched at image build time
by fetch_inpaint_model.py: vision_encoder, embed_tokens, encoder_model,
decoder_model_merged + tokenizer.json.

Pipeline: picture -> 768x768 -> vision encoder (577 image tokens) ++ prompt
tokens -> text encoder -> greedy decode of '<loc_x0><loc_y0><loc_x1><loc_y1>'
boxes (coordinates quantised to 1000 bins).
"""
import json
import os
import re
import threading

import numpy as np
import onnxruntime as ort
from PIL import Image

MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)
SIZE = 768
BOS, PAD, EOS = 0, 1, 2
LAYERS, HEADS, HEAD_DIM = 6, 12, 64


def _bytes_to_unicode():
    bs = list(range(ord('!'), ord('~') + 1)) + list(range(ord('¡'), ord('¬') + 1)) + list(range(ord('®'), ord('ÿ') + 1))
    cs = bs[:]
    n = 0
    for b in range(256):
        if b not in bs:
            bs.append(b)
            cs.append(256 + n)
            n += 1
    return dict(zip(bs, [chr(c) for c in cs]))


class _Tokenizer:
    """Minimal byte-level BPE (BART) — enough to encode prompts and decode
    the model's answers; added tokens like <loc_123> are handled whole."""

    # GPT-2 split pattern; letters approximated with [^\W\d_] (no \p{L} in re)
    SPLIT = re.compile(r"""'s|'t|'re|'ve|'m|'ll|'d| ?[^\W\d_]+| ?\d+| ?[^\s\w]+|\s+(?!\S)|\s+""")

    def __init__(self, path):
        with open(path, encoding='utf-8') as f:
            t = json.load(f)
        self.vocab = t['model']['vocab']
        merges = t['model']['merges']
        merges = [tuple(m.split(' ')) if isinstance(m, str) else tuple(m) for m in merges]
        self.ranks = {m: i for i, m in enumerate(merges)}
        self.added = {a['content']: a['id'] for a in t['added_tokens']}
        self.id_to_tok = {v: k for k, v in self.vocab.items()}
        for k, v in self.added.items():
            self.id_to_tok[v] = k
        self.b2u = _bytes_to_unicode()
        self.u2b = {v: k for k, v in self.b2u.items()}
        self.cache = {}

    def _bpe(self, word):
        if word in self.cache:
            return self.cache[word]
        parts = list(word)
        while len(parts) > 1:
            pairs = [(self.ranks.get((parts[i], parts[i + 1]), 1 << 30), i) for i in range(len(parts) - 1)]
            rank, i = min(pairs)
            if rank == 1 << 30:
                break
            a, b = parts[i], parts[i + 1]
            out = []
            j = 0
            while j < len(parts):
                if j < len(parts) - 1 and parts[j] == a and parts[j + 1] == b:
                    out.append(a + b)
                    j += 2
                else:
                    out.append(parts[j])
                    j += 1
            parts = out
        self.cache[word] = parts
        return parts

    def encode(self, text):
        ids = [BOS]
        for piece in self.SPLIT.findall(text):
            mapped = ''.join(self.b2u[b] for b in piece.encode('utf-8'))
            for tok in self._bpe(mapped):
                ids.append(self.vocab.get(tok, 3))
        ids.append(EOS)
        return ids

    def decode(self, ids):
        out = []
        buf = []
        for i in ids:
            tok = self.id_to_tok.get(int(i), '')
            if tok in self.added:
                if buf:
                    out.append(bytes(self.u2b.get(c, 32) for c in ''.join(buf)).decode('utf-8', 'replace'))
                    buf = []
                if tok not in ('<s>', '</s>', '<pad>'):
                    out.append(tok)
            else:
                buf.append(tok)
        if buf:
            out.append(bytes(self.u2b.get(c, 32) for c in ''.join(buf)).decode('utf-8', 'replace'))
        return ''.join(out)


class WatermarkDetector:
    def __init__(self, model_dir, threads=None):
        opts = ort.SessionOptions()
        if threads:
            opts.intra_op_num_threads = threads
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL

        def load(name):
            return ort.InferenceSession(os.path.join(model_dir, name), opts, providers=['CPUExecutionProvider'])

        self.vision = load('vision_encoder.onnx')
        self.embed = load('embed_tokens.onnx')
        self.encoder = load('encoder_model.onnx')
        self.decoder = load('decoder_model_merged.onnx')
        self.tok = _Tokenizer(os.path.join(model_dir, 'tokenizer.json'))
        self.lock = threading.Lock()

    @staticmethod
    def available(model_dir):
        need = ['vision_encoder.onnx', 'embed_tokens.onnx', 'encoder_model.onnx', 'decoder_model_merged.onnx', 'tokenizer.json']
        return all(os.path.exists(os.path.join(model_dir, n)) for n in need)

    def _pixels(self, rgb):
        img = Image.fromarray(rgb).convert('RGB').resize((SIZE, SIZE), Image.BICUBIC)
        a = (np.asarray(img, dtype=np.float32) / 255.0 - MEAN) / STD
        return a.transpose(2, 0, 1)[None].astype(np.float32)

    def _image_features(self, rgb):
        return self.vision.run(None, {'pixel_values': self._pixels(rgb)})[0]

    def _generate(self, feats, prompt, max_new=256):
        ids = np.array([self.tok.encode(prompt)], dtype=np.int64)
        text = self.embed.run(None, {'input_ids': ids})[0]
        embeds = np.concatenate([feats, text], axis=1).astype(np.float32)
        mask = np.ones(embeds.shape[:2], dtype=np.int64)
        enc = self.encoder.run(None, {'inputs_embeds': embeds, 'attention_mask': mask})[0]

        empty = np.zeros((1, HEADS, 0, HEAD_DIM), dtype=np.float32)
        past = {}
        for li in range(LAYERS):
            for kind in ('decoder', 'encoder'):
                past[f'past_key_values.{li}.{kind}.key'] = empty
                past[f'past_key_values.{li}.{kind}.value'] = empty
        out_names = [o.name for o in self.decoder.get_outputs()]
        seq = [EOS]  # decoder_start_token_id
        nxt = EOS
        for step in range(max_new):
            emb = self.embed.run(None, {'input_ids': np.array([[nxt]], dtype=np.int64)})[0]
            feeds = {
                'encoder_attention_mask': mask,
                'encoder_hidden_states': enc,
                'inputs_embeds': emb.astype(np.float32),
                'use_cache_branch': np.array([step > 0]),
                **past,
            }
            res = dict(zip(out_names, self.decoder.run(None, feeds)))
            logits = res['logits'][0, -1]
            if step == 0:
                nxt = BOS  # forced_bos_token_id
            else:
                # no_repeat_ngram_size=3 (as the model's generation config)
                if len(seq) >= 3:
                    last2 = tuple(seq[-2:])
                    for i in range(len(seq) - 2):
                        if tuple(seq[i:i + 2]) == last2:
                            logits[seq[i + 2]] = -np.inf
                nxt = int(np.argmax(logits))
            seq.append(nxt)
            for li in range(LAYERS):
                past[f'past_key_values.{li}.decoder.key'] = res[f'present.{li}.decoder.key']
                past[f'past_key_values.{li}.decoder.value'] = res[f'present.{li}.decoder.value']
                if step == 0:  # the encoder half is only produced on the first pass
                    past[f'past_key_values.{li}.encoder.key'] = res[f'present.{li}.encoder.key']
                    past[f'past_key_values.{li}.encoder.value'] = res[f'present.{li}.encoder.value']
            if nxt == EOS:
                break
        return self.tok.decode(seq)

    @staticmethod
    def _boxes(text, w, h):
        """'label<loc_a><loc_b><loc_c><loc_d>...' -> pixel boxes."""
        boxes = []
        locs = [int(v) for v in re.findall(r'<loc_(\d+)>', text)]
        for i in range(0, len(locs) - 3, 4):
            x0, y0, x1, y1 = locs[i:i + 4]
            boxes.append((
                (x0 + 0.5) / 1000 * w, (y0 + 0.5) / 1000 * h,
                (x1 + 0.5) / 1000 * w, (y1 + 0.5) / 1000 * h,
            ))
        return boxes

    def locate(self, rgb, what='watermark', feats=None):
        """Boxes (x0, y0, x1, y1) in pixels of `what` in an RGB uint8 array."""
        h, w = rgb.shape[:2]
        with self.lock:
            if feats is None:
                feats = self._image_features(rgb)
            text = self._generate(feats, f'Locate {what} in the image.')
        return self._boxes(text, w, h), text

    def features(self, rgb):
        with self.lock:
            return self._image_features(rgb)


# --------------------------------------------------------------- backends --
#
# boxes(rgb) -> [(x0, y0, x1, y1), ...] in rgb's pixels.

HERE = os.path.dirname(os.path.abspath(__file__))
FLORENCE_DIR = os.environ.get('FQ_FLORENCE_DIR', os.path.join(HERE, 'models', 'florence2'))
YOLO_PATH = os.environ.get('FQ_WM_YOLO', os.path.join(HERE, 'models', 'watermark_yolo.onnx'))

WATERMARK_WORDS = re.compile(
    r'(©|\(c\)|®|™|@|www|https?|\.com|\.net|\.org|\.in\b|stock|preview|sample|copyright|watermark|'
    r'proof|draft|confidential|licen[cs]e|rights|getty|alamy|dreamstime|depositphotos|123rf|istock)',
    re.I,
)


def _quads(text, w, h, per):
    out = []
    for m in re.finditer(r'([^<]*)((?:<loc_\d+>)+)', text):
        label = m.group(1).strip()
        nums = [int(v) for v in re.findall(r'<loc_(\d+)>', m.group(2))]
        for i in range(0, len(nums) - per + 1, per):
            q = nums[i:i + per]
            xs, ys = q[0::2], q[1::2]
            out.append((label, (min(xs) / 1000 * w, min(ys) / 1000 * h, (max(xs) + 1) / 1000 * w, (max(ys) + 1) / 1000 * h)))
    return out


def _overlap(a, b):
    ix = max(0, min(a[2], b[2]) - max(a[0], b[0]))
    iy = max(0, min(a[3], b[3]) - max(a[1], b[1]))
    small = min((a[2] - a[0]) * (a[3] - a[1]), (b[2] - b[0]) * (b[3] - b[1])) or 1
    return ix * iy / small


class FlorenceBoxes:
    """Florence-2: 'a watermark text or logo' boxes + OCR lines that look
    like a watermark (©, www, .com, words repeated across the photo...)."""

    name = 'florence2'

    def __init__(self, model_dir=FLORENCE_DIR):
        self.det = WatermarkDetector(model_dir, threads=int(os.environ.get('FQ_INPAINT_THREADS', '2')))

    def boxes(self, rgb):
        h, w = rgb.shape[:2]
        feats = self.det.features(rgb)
        with self.det.lock:
            a = self.det._generate(feats, 'Locate a watermark text or logo in the image.')
            t = self.det._generate(feats, 'What is the text in the image, with regions?')
        area = w * h
        marks = [b for _, b in _quads(a, w, h, 4) if (b[2] - b[0]) * (b[3] - b[1]) < 0.45 * area]
        texts = [(lbl, b) for lbl, b in _quads(t, w, h, 8) if (b[2] - b[0]) * (b[3] - b[1]) < 0.45 * area]
        counts = {}
        for lbl, _ in texts:
            key = re.sub(r'\W', '', lbl.lower())
            if len(key) >= 3:
                counts[key] = counts.get(key, 0) + 1
        out = list(marks)
        for lbl, b in texts:
            key = re.sub(r'\W', '', lbl.lower())
            if (len(key) >= 3 and counts.get(key, 0) >= 2) or WATERMARK_WORDS.search(lbl) \
                    or any(_overlap(b, m) > 0.5 for m in marks):
                out.append(b)
        return out


def _iou(a, b):
    ix = max(0.0, min(a[2], b[2]) - max(a[0], b[0]))
    iy = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
    inter = ix * iy
    union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / union if union > 0 else 0.0


class YoloBoxes:
    """A YOLO watermark detector exported to ONNX (input 'images' 1x3xSxS,
    output 1x5xN: cx, cy, w, h, score). Run at two sizes and merged."""

    name = 'yolo'

    def __init__(self, path=YOLO_PATH):
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = int(os.environ.get('FQ_INPAINT_THREADS', '2'))
        self.sess = ort.InferenceSession(path, opts, providers=['CPUExecutionProvider'])

    def _run(self, rgb, size, conf):
        import cv2  # noqa: PLC0415
        h, w = rgb.shape[:2]
        k = size / max(h, w)
        rs = cv2.resize(rgb, (round(w * k), round(h * k)), interpolation=cv2.INTER_LINEAR)
        pad = np.full((size, size, 3), 114, np.uint8)
        pad[:rs.shape[0], :rs.shape[1]] = rs
        x = pad.astype(np.float32).transpose(2, 0, 1)[None] / 255.0
        o = self.sess.run(None, {'images': x})[0][0].T
        o = o[o[:, 4] > conf]
        if not len(o):
            return []
        xywh = [[float(cx - bw / 2), float(cy - bh / 2), float(bw), float(bh)] for cx, cy, bw, bh, _ in o]
        keep = np.array(cv2.dnn.NMSBoxes(xywh, o[:, 4].tolist(), conf, 0.45)).flatten()
        out = []
        for i in keep:
            x0, y0 = xywh[i][0] / k, xywh[i][1] / k
            x1, y1 = x0 + xywh[i][2] / k, y0 + xywh[i][3] / k
            cx0, cy0, cx1, cy1 = max(0, x0), max(0, y0), min(w, x1), min(h, y1)
            # boxes that are mostly in the letterbox padding aren't real
            if cx1 - cx0 < 4 or cy1 - cy0 < 4 or (cx1 - cx0) * (cy1 - cy0) < 0.5 * (x1 - x0) * (y1 - y0):
                continue
            out.append((cx0, cy0, cx1, cy1, float(o[i, 4])))
        return out

    def boxes(self, rgb):
        """(x0, y0, x1, y1, confidence). A box found at both sizes is much
        more likely a real watermark, so its confidence gets a boost."""
        a, b = self._run(rgb, 640, 0.25), self._run(rgb, 1024, 0.25)
        out = []
        for mine, other in ((a, b), (b, a)):
            for bx in mine:
                both = any(_iou(bx, o) > 0.3 for o in other)
                out.append((*bx[:4], min(1.0, bx[4] + (0.2 if both else 0.0))))
        return sorted(out, key=lambda t: -t[4])


def available():
    return os.path.exists(YOLO_PATH) or WatermarkDetector.available(FLORENCE_DIR)


def load():
    pick = os.environ.get('FQ_WM_DETECTOR', '')
    if pick != 'florence2' and os.path.exists(YOLO_PATH):
        return YoloBoxes()
    return FlorenceBoxes()
