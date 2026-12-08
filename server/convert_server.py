"""
Document conversion service.

Runs the same class of engine the big online converters use on their servers:
  - Word / PowerPoint / Excel -> PDF   via LibreOffice headless
  - PDF -> Word (.docx)                via fq_pdf2word (our engine), pdf2docx as fallback
  - PDF -> PowerPoint (.pptx)          via PyMuPDF page render + python-pptx (one slide per page)
  - PDF -> Excel (.xlsx)               via PyMuPDF table detection + openpyxl

Everything happens on the server host — files go to a per-request temp folder
and are deleted straight after the response. Website visitors install nothing.

    pip install -r requirements.txt
    python server/convert_server.py            # or: npm run server

Endpoints
    GET  /health                     -> { status, libreoffice, pdf2docx, unlock, ... }
    POST /convert/word-to-pdf        -> field "file" (.docx/.doc/.odt/.rtf/.txt) -> PDF
    POST /convert/powerpoint-to-pdf  -> field "file" (.pptx/.ppt/.odp) -> PDF
    POST /convert/excel-to-pdf       -> field "file" (.xlsx/.xls/.ods/.csv) -> PDF
    POST /convert/pdf-to-word        -> field "file" (.pdf) [+ "pages" e.g. "1-3,7"] -> .docx
    POST /convert/pdf-to-powerpoint  -> field "file" (.pdf) [+ "pages" e.g. "1-3,7"] -> .pptx
    POST /convert/pdf-to-excel       -> field "file" (.pdf) [+ "pages" e.g. "1-3,7"] -> .xlsx
    POST /pdf/unlock            -> field "file" (.pdf) [+ "password"] -> decrypted PDF
    POST /pdf/protect           -> field "file" (.pdf) + "password" (4-6 chars) -> encrypted PDF
    POST /pdf/compress          -> field "file" (.pdf) + "level" [+ "targetKb"] -> smaller PDF
    POST /pdf/fill-sign         -> JSON { pdf(base64), form_fields[], signatures[] } -> { modifiedPdf }
"""

import base64
import glob
import io
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
import warnings

warnings.filterwarnings("ignore", message=r"The `fitz` API")

from flask import Flask, request, send_file, jsonify
from flask_cors import CORS
from werkzeug.utils import secure_filename

app = Flask(__name__)

# Dev: allow everything. Production: set ALLOWED_ORIGINS to your site's origin(s),
# comma-separated, e.g. "https://imresizer.app,https://www.imresizer.app".
_origins = os.environ.get("ALLOWED_ORIGINS", "").strip()
CORS(
    app,
    origins=[o.strip() for o in _origins.split(",") if o.strip()] or "*",
    expose_headers=[
        "X-Signatures-Removed", "Content-Disposition",
        "X-Original-Size", "X-Compressed-Size", "X-Reduction", "X-Compression-Note",
    ],
)

# Hard ceilings on uploads — the safety net for a small VM. The web client caps
# below these (20 MB for office/PDF conversions, 50 MB for unlock/protect, 80 MB
# for compress). Compress is the only route allowed the larger size, because it
# is cheap per MB compared to a LibreOffice or pdf2docx conversion.
# Also set nginx `client_max_body_size 85m;` and `proxy_read_timeout 300s;`.
MAX_CONTENT_LENGTH = int(os.environ.get("MAX_UPLOAD_MB", "55")) * 1024 * 1024
COMPRESS_MAX_CONTENT_LENGTH = int(os.environ.get("MAX_COMPRESS_UPLOAD_MB", "85")) * 1024 * 1024
app.config["MAX_CONTENT_LENGTH"] = max(MAX_CONTENT_LENGTH, COMPRESS_MAX_CONTENT_LENGTH)


@app.before_request
def _limit_upload_size():
    limit = COMPRESS_MAX_CONTENT_LENGTH if request.endpoint == "pdf_compress" else MAX_CONTENT_LENGTH
    if (request.content_length or 0) > limit:
        return jsonify({"error": f"That file is too large (limit {limit // (1024 * 1024)} MB)."}), 413
    return None


CONVERT_TIMEOUT = 180  # seconds (LibreOffice subprocess)

WORD_EXT = {".docx", ".doc", ".odt", ".rtf", ".txt", ".wpd", ".fodt"}
PPT_EXT = {".pptx", ".ppt", ".odp", ".pps", ".ppsx", ".fodp", ".key"}
EXCEL_EXT = {".xlsx", ".xls", ".ods", ".csv", ".xlsm", ".fods", ".tsv"}
DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

try:
    # AI upscale / enhance (Real-ESRGAN via OpenCV DNN — see upscale_engine.py)
    import cv2 as _cv2
    import upscale_engine as _upscale
    from PIL import Image as _UpImage, ImageOps as _UpImageOps

    HAS_UPSCALE = _upscale.available()
except Exception:  # noqa: BLE001
    _cv2 = None
    _upscale = None
    HAS_UPSCALE = False

try:
    # AI inpainting for Remove Watermark (LaMa via onnxruntime — see inpaint_engine.py)
    import inpaint_engine as _inpaint

    HAS_INPAINT = _inpaint.available()
except Exception:  # noqa: BLE001
    _inpaint = None
    HAS_INPAINT = False

try:
    # Automatic watermark removal: detector (watermark_detect.py) + un-blend/LaMa (watermark_auto.py)
    import watermark_auto as _wm_auto

    HAS_WM_AUTO = HAS_UPSCALE and HAS_INPAINT and _wm_auto.available()
except Exception:  # noqa: BLE001
    _wm_auto = None
    HAS_WM_AUTO = False

try:
    from pdf2docx import Converter as _Pdf2DocxConverter  # noqa: N814

    HAS_PDF2DOCX = True
except Exception:  # noqa: BLE001
    _Pdf2DocxConverter = None
    HAS_PDF2DOCX = False

try:
    # Our own PDF -> Word engine (rebuilds flowing paragraphs, lists, tables,
    # headers/footers, columns). pdf2docx stays as the fallback.
    import fq_pdf2word as _fq_pdf2word

    HAS_FQ_P2W = True
except Exception:  # noqa: BLE001
    _fq_pdf2word = None
    HAS_FQ_P2W = False

try:
    import pikepdf

    HAS_PIKEPDF = True
except Exception:  # noqa: BLE001
    pikepdf = None
    HAS_PIKEPDF = False

try:
    import pymupdf  # PyMuPDF
    from PIL import Image as _PILImage

    HAS_COMPRESS = True
except Exception:  # noqa: BLE001
    pymupdf = None
    _PILImage = None
    HAS_COMPRESS = False

try:
    from pptx import Presentation as _PptxPresentation
    from pptx.util import Emu as _PptxEmu

    HAS_PPTX = True
except Exception:  # noqa: BLE001
    _PptxPresentation = None
    _PptxEmu = None
    HAS_PPTX = False

try:
    from openpyxl import Workbook as _OpenpyxlWorkbook
    from openpyxl.styles import Font as _XlFont, Border as _XlBorder, Side as _XlSide, PatternFill as _XlFill
    from openpyxl.utils import get_column_letter

    _XL_SIDE = _XlSide(style="thin", color="BFBFBF")
    _XL_BOX = _XlBorder(left=_XL_SIDE, right=_XL_SIDE, top=_XL_SIDE, bottom=_XL_SIDE)
    _XL_HEADER_FILL = _XlFill("solid", fgColor="F2F2F2")
    HAS_XLSX = True
except Exception:  # noqa: BLE001
    _OpenpyxlWorkbook = _XlFont = _XlBorder = _XlSide = _XlFill = None
    get_column_letter = None
    _XL_SIDE = _XL_BOX = _XL_HEADER_FILL = None
    HAS_XLSX = False


# --------------------------------------------------------------------------- #
#  LibreOffice
# --------------------------------------------------------------------------- #
def find_soffice():
    for name in ("soffice", "soffice.com", "libreoffice"):
        found = shutil.which(name)
        if found:
            return found
    candidates = [
        r"C:\Program Files\LibreOffice\program\soffice.com",
        r"C:\Program Files\LibreOffice\program\soffice.exe",
        r"C:\Program Files (x86)\LibreOffice\program\soffice.com",
        r"C:\Program Files (x86)\LibreOffice\program\soffice.exe",
        "/usr/bin/soffice",
        "/usr/local/bin/soffice",
        "/opt/libreoffice/program/soffice",
        "/Applications/LibreOffice.app/Contents/MacOS/soffice",
    ]
    for path in candidates:
        if os.path.isfile(path):
            return path
    return None


SOFFICE = find_soffice()


def libreoffice_convert(src_path, work_dir, target):
    """Convert src_path -> `target` (e.g. 'pdf', 'docx') inside work_dir."""
    if not SOFFICE:
        raise RuntimeError("LibreOffice is not installed on the server.")

    # A private profile per call avoids LibreOffice's single-instance lock.
    profile = os.path.join(work_dir, "lo_profile")
    os.makedirs(profile, exist_ok=True)
    profile_uri = "file:///" + profile.replace("\\", "/").lstrip("/")

    cmd = [
        SOFFICE,
        "-env:UserInstallation=" + profile_uri,
        "--headless",
        "--norestore",
        "--nolockcheck",
        "--nodefault",
        "--nofirststartwizard",
        "--convert-to",
        target,
        "--outdir",
        work_dir,
        src_path,
    ]
    proc = subprocess.run(
        cmd, capture_output=True, text=True, timeout=CONVERT_TIMEOUT, cwd=work_dir
    )
    ext = "." + target.split(":")[0]
    produced = [p for p in glob.glob(os.path.join(work_dir, "*" + ext)) if p != src_path]
    if not produced:
        raise RuntimeError(
            "LibreOffice could not convert the file. "
            + (proc.stderr or proc.stdout or "").strip()
        )
    return produced[0]


# --------------------------------------------------------------------------- #
#  helpers
# --------------------------------------------------------------------------- #
def parse_pages(spec, total=None):
    """'1-3,7' (1-indexed) -> sorted 0-indexed list. None/'' -> None (all pages)."""
    spec = (spec or "").strip()
    if not spec:
        return None
    out = set()
    for chunk in spec.split(","):
        chunk = chunk.strip()
        if not chunk:
            continue
        m = re.match(r"^(\d+)\s*-\s*(\d+)$", chunk)
        if m:
            a, b = int(m.group(1)), int(m.group(2))
            for n in range(min(a, b), max(a, b) + 1):
                out.add(n - 1)
        elif chunk.isdigit():
            out.add(int(chunk) - 1)
        else:
            raise ValueError(f"Bad page range: '{chunk}'")
    pages = sorted(n for n in out if n >= 0 and (total is None or n < total))
    return pages or None


def strip_signatures(pdf):
    """Remove digital-signature fields and their on-page widgets.

    Decrypting a PDF rewrites its bytes, which always breaks any embedded
    digital signature (the signed byte range no longer matches). If we leave
    the now-broken signature in place, viewers stamp a yellow
    "Signature Not Verified" / "?" marker over the page — which is exactly
    what happens with signed-then-encrypted docs like Aadhaar. The big online
    unlock tools drop the signature instead, leaving a clean PDF. We do the
    same. Returns the number of signatures removed.
    """
    removed = 0
    root = pdf.Root

    def objgen(obj):
        try:
            return obj.objgen
        except Exception:  # noqa: BLE001
            return None

    def is_sig_dict(obj):
        try:
            if str(obj.get("/FT")) == "/Sig":
                return True
            parent = obj.get("/Parent")
            if parent is not None and str(parent.get("/FT")) == "/Sig":
                return True
        except Exception:  # noqa: BLE001
            pass
        return False

    # 1. Signature entries in the AcroForm field tree.
    sig_ids = set()
    acro = root.get("/AcroForm")
    if acro is not None and "/Fields" in acro:
        kept_fields = []
        for f in list(acro.Fields):
            if is_sig_dict(f):
                removed += 1
                sig_ids.add(objgen(f))
                for kid in (f.get("/Kids") or []):
                    sig_ids.add(objgen(kid))
            else:
                kept_fields.append(f)
        if kept_fields:
            acro.Fields = pdf.make_indirect(pikepdf.Array(kept_fields))
            if "/SigFlags" in acro:
                del acro.SigFlags
        elif "/AcroForm" in root:
            del root.AcroForm

    # 2. Signature widget annotations on every page.
    for page in pdf.pages:
        annots = page.get("/Annots")
        if annots is None:
            continue
        original = list(annots)
        kept = [
            a for a in original
            if objgen(a) not in sig_ids and not is_sig_dict(a)
        ]
        if len(kept) != len(original):
            if kept:
                page.Annots = pdf.make_indirect(pikepdf.Array(kept))
            elif "/Annots" in page:
                del page.Annots

    return removed


# --------------------------------------------------------------------------- #
#  PDF compression (PyMuPDF) — recompress embedded images, keep text vector
# --------------------------------------------------------------------------- #
COMPRESS_LEVELS = {
    # long-edge pixel cap, JPEG quality
    "light": None,                       # lossless restructure only
    "medium": {"cap": 1700, "quality": 62},
    "strong": {"cap": 1100, "quality": 45},
    "extreme": {"cap": 850, "quality": 32},
}


def _recompress_images(doc, cap, quality):
    changed = 0
    seen = set()  # an image shared by many pages (a logo) must only be redone once
    for page in doc:
        for img in page.get_images(full=True):
            xref = img[0]
            if xref in seen:
                continue
            seen.add(xref)
            try:
                info = doc.extract_image(xref)
                if not info or not info.get("image"):
                    continue
                pil = _PILImage.open(io.BytesIO(info["image"]))
                w, h = pil.size
                if max(w, h) > cap:
                    s = cap / float(max(w, h))
                    pil = pil.resize((max(1, int(w * s)), max(1, int(h * s))), _PILImage.LANCZOS)
                if pil.mode in ("RGBA", "P", "LA", "PA"):
                    pil = pil.convert("RGB")
                elif pil.mode not in ("RGB", "L"):
                    pil = pil.convert("RGB")
                buf = io.BytesIO()
                pil.save(buf, "JPEG", quality=quality, optimize=True, progressive=True)
                if buf.tell() < len(info["image"]):
                    page.replace_image(xref, stream=buf.getvalue())
                    changed += 1
            except Exception:  # noqa: BLE001, PERF203
                continue
    return changed


def _save_optimized(doc, aggressive=True):
    if aggressive:
        # garbage=3 dedupes shared objects (e.g. one image reused on many pages);
        # clean=True rewrites content streams. Both help size but can mangle an
        # unusual PDF — the caller validates the result and retries conservative.
        return doc.tobytes(
            garbage=3, deflate=True, deflate_images=True, deflate_fonts=True, clean=True,
        )
    # conservative: compact the xref and deflate streams only, never touch content.
    return doc.tobytes(garbage=1, deflate=True, deflate_images=True, deflate_fonts=True)


def _pdf_intact(data, expected_pages):
    """A compressed PDF must reopen and still have every page — catches the
    case where an aggressive save collapses the file to a few KB of structure."""
    if not data or len(data) < 400:
        return False
    try:
        d = pymupdf.open(stream=data, filetype="pdf")
        try:
            return d.page_count == expected_pages
        finally:
            d.close()
    except Exception:  # noqa: BLE001
        return False


# Target-size search: image long-edge caps from sharp to the readability floor
# (~720 px across an A4 page is still legible text), and the JPEG quality range.
# Below TARGET_Q_GOOD, JPEG ringing around letters gets ugly, so a smaller
# picture at decent quality beats a bigger one at very low quality.
TARGET_CAPS = [2000, 1600, 1300, 1100, 950, 820, 720]
TARGET_Q_MIN, TARGET_Q_GOOD, TARGET_Q_MAX = 24, 36, 85


# Hitting a target size can take many full compressions. On a big PDF that adds
# up, so stop trying new settings after this long and return the best so far
# (one attempt already running may still finish; gunicorn's limit is 300 s).
TARGET_BUDGET_S = 150


def _compress_to_target(raw, attempt, target_bytes, budget=TARGET_BUDGET_S):
    """Smallest change that fits: lossless first; then the largest image cap
    that fits at good quality, with the highest quality that still fits; only
    if no cap manages good quality, the largest cap that fits at all."""
    deadline = time.monotonic() + budget

    def out_of_time():
        return time.monotonic() >= deadline

    smallest = raw
    out = attempt(None)
    if out is not None:
        if len(out) <= target_bytes:
            return out, "reached target (lossless)"
        smallest = min(smallest, out, key=len)

    def highest_q(cap, lo, hi, base):
        best = base
        for _ in range(4):
            mid = (lo + hi + 1) // 2
            if mid <= lo or out_of_time():
                break
            trial = attempt({"cap": cap, "quality": mid})
            if trial is not None and len(trial) <= target_bytes:
                best, lo = trial, mid
            else:
                hi = mid - 1
        return best, lo

    fallback = None
    for cap in TARGET_CAPS:
        if out_of_time():
            break
        good = attempt({"cap": cap, "quality": TARGET_Q_GOOD})
        if good is not None:
            smallest = min(smallest, good, key=len)
            if len(good) <= target_bytes:
                best, q = highest_q(cap, TARGET_Q_GOOD, TARGET_Q_MAX, good)
                return best, f"reached target ({cap}px, q{q})"
        if fallback is None and not out_of_time():
            low = attempt({"cap": cap, "quality": TARGET_Q_MIN})
            if low is not None:
                smallest = min(smallest, low, key=len)
                if len(low) <= target_bytes:
                    best, q = highest_q(cap, TARGET_Q_MIN, TARGET_Q_GOOD - 1, low)
                    fallback = (best, f"reached target ({cap}px, q{q})")
    if fallback:
        return fallback

    if len(smallest) >= len(raw):
        return raw, "couldn't compress this PDF further without risking its contents"
    return smallest, "smallest without further quality loss - target not reached"


def compress_pdf(raw, level="medium", target_bytes=None):
    """Return (compressed_bytes, note). Text stays selectable at every level."""
    src = pymupdf.open(stream=raw, filetype="pdf")
    n_pages = src.page_count
    src.close()

    best = raw
    note = ""

    def attempt(params):
        # Try the aggressive save, then a conservative one; return the first
        # result that reopens with every page intact, else None.
        for aggressive in (True, False):
            d = pymupdf.open(stream=raw, filetype="pdf")
            try:
                if params:
                    _recompress_images(d, params["cap"], params["quality"])
                out = _save_optimized(d, aggressive=aggressive)
            finally:
                d.close()
            if _pdf_intact(out, n_pages):
                return out
        return None

    if target_bytes:
        return _compress_to_target(raw, attempt, target_bytes)

    order = [level] if level in COMPRESS_LEVELS else ["medium"]
    for name in order:
        out = attempt(COMPRESS_LEVELS[name])
        if out is None:
            continue  # this preset produced a broken PDF — skip it
        if len(out) < len(best):
            best = out
            note = f"compressed ({name})"
        if target_bytes and len(out) <= target_bytes:
            return out, f"reached target ({name})"

    if best is raw:
        return raw, "couldn't compress this PDF further without risking its contents"
    if target_bytes and len(best) > target_bytes:
        note = "smallest without further quality loss — target not reached"
    if len(best) >= len(raw):
        return raw, "already optimised — nothing to gain"
    return best, note or "compressed"


# --------------------------------------------------------------------------- #
#  PDF -> PowerPoint — render each page and drop it onto its own slide
# --------------------------------------------------------------------------- #
PT_PER_EMU = 12700          # 1 pt = 12700 EMU (python-pptx unit)
PDF_TO_PPTX_DPI = 150       # render resolution for the page images


def pdf_to_pptx_bytes(raw, pages=None):
    """PDF bytes -> .pptx bytes. One slide per page, page rendered as a picture
    that fills the slide; the slide takes the page's own size and aspect ratio
    so nothing is stretched or cropped."""
    doc = pymupdf.open(stream=raw, filetype="pdf")
    try:
        if doc.needs_pass:
            raise RuntimeError("This PDF is password-protected. Unlock it first.")
        total = doc.page_count
        indices = pages if pages is not None else list(range(total))
        indices = [i for i in indices if 0 <= i < total]
        if not indices:
            raise RuntimeError("No pages to convert.")

        zoom = PDF_TO_PPTX_DPI / 72.0
        matrix = pymupdf.Matrix(zoom, zoom)

        prs = _PptxPresentation()
        first = doc[indices[0]].rect
        prs.slide_width = _PptxEmu(int(first.width * PT_PER_EMU))
        prs.slide_height = _PptxEmu(int(first.height * PT_PER_EMU))
        blank = prs.slide_layouts[6]

        for i in indices:
            page = doc[i]
            rect = page.rect
            pix = page.get_pixmap(matrix=matrix, alpha=False)
            png = pix.tobytes("png")
            slide = prs.slides.add_slide(blank)
            slide.shapes.add_picture(
                io.BytesIO(png), 0, 0,
                width=_PptxEmu(int(rect.width * PT_PER_EMU)),
                height=_PptxEmu(int(rect.height * PT_PER_EMU)),
            )

        buf = io.BytesIO()
        prs.save(buf)
        return buf.getvalue()
    finally:
        doc.close()


# --------------------------------------------------------------------------- #
#  PDF -> Excel — detect tables + carry over borders, bold, size, colour
# --------------------------------------------------------------------------- #
_XL_NUM = re.compile(r"^-?\$?€?£?\s?\(?-?[\d,]*\.?\d+\)?%?$")


def _xl_coerce(value):
    """Turn '1,234', '(45)', '$12.50', '7%' into real numbers; leave text alone."""
    if value is None:
        return ""
    s = str(value).strip()
    if not s or not _XL_NUM.match(s):
        return s
    negative = s.startswith("(") and s.endswith(")")
    t = s.strip("()%").lstrip("$€£").replace(",", "").strip()
    try:
        n = float(t)
        if negative:
            n = -n
        return int(n) if n.is_integer() else n
    except ValueError:
        return s


def _rect_hit(a, b):
    """Do rectangles a and b overlap (with a small tolerance)?"""
    return (a[0] < b[2] - 0.5 and a[2] > b[0] + 0.5
            and a[1] < b[3] - 0.5 and a[3] > b[1] + 0.5)


def _collect_spans(page):
    """Flat list of text spans: {text, bbox, size, bold, italic, color}."""
    out = []
    try:
        data = page.get_text("dict")
    except Exception:  # noqa: BLE001
        return out
    for block in data.get("blocks", []):
        for line in block.get("lines", []):
            for s in line.get("spans", []):
                txt = s.get("text", "")
                if not txt.strip():
                    continue
                font = (s.get("font") or "").lower()
                flags = s.get("flags", 0)
                out.append({
                    "text": txt,
                    "bbox": tuple(s.get("bbox", (0, 0, 0, 0))),
                    "size": float(s.get("size", 0) or 0),
                    "bold": bool(flags & 16) or "bold" in font or "black" in font or "heavy" in font or "semibold" in font,
                    "italic": bool(flags & 2) or "italic" in font or "oblique" in font,
                    "color": int(s.get("color", 0) or 0),
                })
    return out


def _xl_style_in(spans, bbox, median_size):
    """Aggregate the span style inside a cell bbox -> style dict or None."""
    hits = [s for s in spans if _rect_hit(s["bbox"], bbox)]
    if not hits:
        return None
    size = max(s["size"] for s in hits)
    bold = any(s["bold"] for s in hits)
    big = size >= median_size + 1.5
    colors = [s["color"] for s in hits if s["color"] not in (0,)]
    return {
        "bold": bold or big,
        "italic": any(s["italic"] for s in hits),
        "size": round(min(max(size, 6.0), 36.0), 1) if size else None,
        "color": ("%06X" % colors[0]) if colors else None,
        "big": big,
    }


def _xl_font(style):
    if not style:
        return None
    kw = {}
    if style.get("bold"):
        kw["bold"] = True
    if style.get("italic"):
        kw["italic"] = True
    if style.get("size"):
        kw["size"] = style["size"]
    if style.get("color") and style["color"].upper() not in ("000000", "FFFFFF"):
        kw["color"] = style["color"]
    return _XlFont(**kw) if kw else None


def _xl_cluster_rows(words, tol):
    words = sorted(words, key=lambda w: ((w[1] + w[3]) / 2, w[0]))
    rows, cur, cy = [], [], None
    for w in words:
        c = (w[1] + w[3]) / 2
        if cy is None or abs(c - cy) <= tol:
            cur.append(w)
            cy = c if cy is None else (cy + c) / 2
        else:
            rows.append(cur)
            cur = [w]
            cy = c
    if cur:
        rows.append(cur)
    return rows


def _xl_whitespace_table(page):
    """Last-resort: words -> grid of (text, bbox) cells using whitespace bands."""
    words = [w for w in page.get_text("words") if w[4].strip()]
    if not words:
        return None
    heights = sorted(w[3] - w[1] for w in words if w[3] > w[1])
    line_h = heights[len(heights) // 2] if heights else 10
    rows = _xl_cluster_rows(words, max(3, line_h * 0.6))

    x0 = min(w[0] for w in words)
    x1 = max(w[2] for w in words)
    span = int(x1 - x0) + 1
    occ = bytearray(span)
    for w in words:
        for i in range(max(0, int(w[0] - x0)), min(span, int(w[2] - x0) + 1)):
            occ[i] = 1

    gap_min = max(6, line_h * 1.1)
    bounds, i = [x0 - 1], 0
    while i < span:
        if occ[i] == 0:
            j = i
            while j < span and occ[j] == 0:
                j += 1
            if j - i >= gap_min:
                bounds.append(x0 + i + (j - i) / 2)
            i = j
        else:
            i += 1
    bounds.append(x1 + 1)
    ncol = len(bounds) - 1

    def col_of(xc):
        for k in range(ncol):
            if bounds[k] <= xc < bounds[k + 1]:
                return k
        return ncol - 1

    grid = []
    for r in rows:
        cells = [None] * ncol
        for w in sorted(r, key=lambda w: w[0]):
            ci = col_of((w[0] + w[2]) / 2)
            if cells[ci] is None:
                cells[ci] = [w[4], [w[0], w[1], w[2], w[3]]]
            else:
                cells[ci][0] += " " + w[4]
                bb = cells[ci][1]
                bb[0] = min(bb[0], w[0]); bb[1] = min(bb[1], w[1])
                bb[2] = max(bb[2], w[2]); bb[3] = max(bb[3], w[3])
        grid.append([(c[0], tuple(c[1])) if c else ("", None) for c in cells])

    keep = [k for k in range(ncol) if any(row[k][0].strip() for row in grid)]
    grid = [[row[k] for k in keep] for row in grid]
    grid = [row for row in grid if any(c[0].strip() for c in row)]
    if len(grid) < 2:
        return None
    xs = [c[1] for row in grid for c in row if c[1]]
    ys = [c[1] for row in grid for c in row if c[1]]
    bbox = (min(b[0] for b in xs), min(b[1] for b in ys),
            max(b[2] for b in xs), max(b[3] for b in ys))
    return {"cells": grid, "ruled": False, "bbox": bbox}


def _table_cells(table):
    """PyMuPDF Table -> list of rows, each a list of (text, bbox|None)."""
    values = table.extract()
    out = []
    for ri, row in enumerate(table.rows):
        vals = values[ri] if ri < len(values) else []
        line = []
        for ci, bb in enumerate(row.cells):
            txt = vals[ci] if ci < len(vals) and vals[ci] is not None else ""
            line.append((str(txt), tuple(bb) if bb else None))
        out.append(line)
    return out


def _xl_find_tables(page):
    """Return [{cells, ruled, bbox}] for the page (ruled first, then text, then whitespace)."""
    for kwargs, ruled in ((dict(), True), (dict(strategy="text"), False)):
        try:
            found = [t for t in page.find_tables(**kwargs).tables if len(t.rows) > 1]
        except Exception:  # noqa: BLE001
            found = []
        if found:
            return [{"cells": _table_cells(t), "ruled": ruled, "bbox": tuple(t.bbox)} for t in found]
    ws = _xl_whitespace_table(page)
    return [ws] if ws else []


def _xl_headings(spans, table_bboxes, median_size):
    """Lines of bold / oversized text that sit outside every table -> heading rows."""
    out = []
    for s in spans:
        if s["size"] < median_size + 1.5 and not s["bold"]:
            continue
        if not any(ch.isalpha() for ch in s["text"]):
            continue
        if any(_rect_hit(s["bbox"], tb) for tb in table_bboxes):
            continue
        out.append({
            "text": s["text"].strip(),
            "y": s["bbox"][1],
            "style": {
                "bold": True,
                "italic": s["italic"],
                "size": round(min(max(s["size"], 6.0), 36.0), 1) if s["size"] else None,
                "color": ("%06X" % s["color"]) if s["color"] not in (0,) else None,
                "big": s["size"] >= median_size + 1.5,
            },
        })
    # merge duplicate/adjacent fragments on the same visual line
    out.sort(key=lambda h: h["y"])
    merged = []
    for h in out:
        if merged and abs(h["y"] - merged[-1]["y"]) < 3:
            merged[-1]["text"] = (merged[-1]["text"] + " " + h["text"]).strip()
        else:
            merged.append(h)
    return merged


def pdf_to_xlsx_bytes(raw, pages=None):
    """PDF bytes -> .xlsx bytes. One worksheet per page; cell borders, bold text,
    headings, font size and colour are carried over from the page."""
    doc = pymupdf.open(stream=raw, filetype="pdf")
    try:
        if doc.needs_pass:
            raise RuntimeError("This PDF is password-protected. Unlock it first.")
        indices = pages if pages is not None else list(range(doc.page_count))
        indices = [i for i in indices if 0 <= i < doc.page_count]

        wb = _OpenpyxlWorkbook()
        wb.remove(wb.active)
        found_any = False

        for i in indices:
            page = doc[i]
            tables = _xl_find_tables(page)
            if not tables:
                continue

            spans = _collect_spans(page)
            sizes = sorted(s["size"] for s in spans if s["size"] > 0)
            median_size = sizes[len(sizes) // 2] if sizes else 11.0
            headings = _xl_headings(spans, [t["bbox"] for t in tables], median_size)

            ws = wb.create_sheet(f"Page {i + 1}")
            found_any = True
            row_no = 1
            col_w = {}

            # interleave headings and tables top-to-bottom
            items = ([("heading", h["y"], h) for h in headings]
                     + [("table", t["bbox"][1], t) for t in tables])
            items.sort(key=lambda it: it[1])

            for kind, _y, obj in items:
                if kind == "heading":
                    cell = ws.cell(row=row_no, column=1, value=obj["text"])
                    font = _xl_font(obj["style"])
                    if font:
                        cell.font = font
                    if obj["style"].get("big"):
                        ws.row_dimensions[row_no].height = max(18, obj["style"]["size"] * 1.4)
                    row_no += 2
                    continue

                rows = obj["cells"]
                ruled = obj["ruled"]
                header_is_bold = None
                for ri, row in enumerate(rows):
                    non_empty_bold = []
                    for ci, (text, bbox) in enumerate(row, start=1):
                        val = _xl_coerce(text)
                        c = ws.cell(row=row_no, column=ci)
                        if val != "":
                            c.value = val
                        if ruled:
                            c.border = _XL_BOX
                        style = _xl_style_in(spans, bbox, median_size) if bbox else None
                        font = _xl_font(style)
                        if font:
                            c.font = font
                        if val != "":
                            non_empty_bold.append(bool(style and style["bold"]))
                        if bbox:
                            w = (bbox[2] - bbox[0]) / 5.2
                            col_w[ci] = min(80, max(col_w.get(ci, 8.0), w))
                    if ri == 0:
                        header_is_bold = bool(non_empty_bold) and all(non_empty_bold)
                    if ri == 0 and header_is_bold:
                        for ci in range(1, len(row) + 1):
                            ws.cell(row=row_no, column=ci).fill = _XL_HEADER_FILL
                    row_no += 1
                row_no += 1  # spacer after the table

            for ci, w in col_w.items():
                ws.column_dimensions[get_column_letter(ci)].width = round(w, 1)

        if not found_any:
            raise RuntimeError(
                "No tables or tabular text were found in this PDF. "
                "Scanned/image-only PDFs need OCR first."
            )

        buf = io.BytesIO()
        wb.save(buf)
        return buf.getvalue()
    finally:
        doc.close()


def send_bytes(data, download_name, mimetype):
    return send_file(
        io.BytesIO(data),
        mimetype=mimetype,
        as_attachment=True,
        download_name=download_name,
        max_age=0,
    )


# --------------------------------------------------------------------------- #
#  routes
# --------------------------------------------------------------------------- #
@app.get("/health")
def health():
    return jsonify(
        {
            "status": "healthy" if (SOFFICE or HAS_PDF2DOCX or HAS_PIKEPDF) else "degraded",
            "libreoffice": bool(SOFFICE),
            "soffice": SOFFICE,
            "pdf2docx": HAS_PDF2DOCX,
            "pikepdf": HAS_PIKEPDF,
            "python_pptx": HAS_PPTX,
            "openpyxl": HAS_XLSX,
            "word_to_pdf": bool(SOFFICE),
            "powerpoint_to_pdf": bool(SOFFICE),
            "excel_to_pdf": bool(SOFFICE),
            "pdf_to_word": HAS_FQ_P2W or HAS_PDF2DOCX,
            "pdf_to_word_engine": "fq" if HAS_FQ_P2W else ("pdf2docx" if HAS_PDF2DOCX else None),
            # scanned pages can be sent as OCR data (words, lines, table cells)
            "pdf_to_word_ocr": bool(HAS_FQ_P2W and getattr(_fq_pdf2word, "ocr_spans", None)),
            "pdf_to_powerpoint": HAS_PPTX and HAS_COMPRESS,
            "pdf_to_excel": HAS_XLSX and HAS_COMPRESS,
            "unlock": HAS_PIKEPDF,
            "protect": HAS_PIKEPDF,
            "compress": HAS_COMPRESS,
            "fill_sign": HAS_COMPRESS,
            "upscale": HAS_UPSCALE,
            "inpaint": HAS_INPAINT,
            "watermark_auto": HAS_WM_AUTO,
        }
    )


@app.post("/convert/word-to-pdf")
def word_to_pdf():
    if "file" not in request.files:
        return jsonify({"error": "No file provided (expected multipart field 'file')."}), 400

    upload = request.files["file"]
    name = secure_filename(upload.filename or "document")
    ext = os.path.splitext(name)[1].lower()
    if ext not in WORD_EXT:
        return jsonify({"error": f"Unsupported file type '{ext or '?'}'."}), 415
    if not SOFFICE:
        return jsonify({"error": "LibreOffice is not installed on the conversion server."}), 503

    work_dir = tempfile.mkdtemp(prefix="imr_w2p_")
    try:
        src_path = os.path.join(work_dir, "input" + ext)
        upload.save(src_path)
        out_path = libreoffice_convert(src_path, work_dir, "pdf:writer_pdf_Export")
        with open(out_path, "rb") as fh:
            data = fh.read()
    except subprocess.TimeoutExpired:
        return jsonify({"error": "Conversion timed out. The document may be too large."}), 504
    except Exception as exc:  # noqa: BLE001
        return jsonify({"error": str(exc)}), 500
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)

    return send_bytes(data, os.path.splitext(name)[0] + ".pdf", "application/pdf")


@app.post("/convert/powerpoint-to-pdf")
def powerpoint_to_pdf():
    if "file" not in request.files:
        return jsonify({"error": "No file provided (expected multipart field 'file')."}), 400

    upload = request.files["file"]
    name = secure_filename(upload.filename or "presentation")
    ext = os.path.splitext(name)[1].lower()
    if ext not in PPT_EXT:
        return jsonify({"error": f"Unsupported file type '{ext or '?'}'. Upload a .pptx, .ppt or .odp."}), 415
    if not SOFFICE:
        return jsonify({"error": "LibreOffice is not installed on the conversion server."}), 503

    work_dir = tempfile.mkdtemp(prefix="imr_p2pdf_")
    try:
        src_path = os.path.join(work_dir, "input" + ext)
        upload.save(src_path)
        out_path = libreoffice_convert(src_path, work_dir, "pdf:impress_pdf_Export")
        with open(out_path, "rb") as fh:
            data = fh.read()
    except subprocess.TimeoutExpired:
        return jsonify({"error": "Conversion timed out. The presentation may be too large."}), 504
    except Exception as exc:  # noqa: BLE001
        return jsonify({"error": str(exc)}), 500
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)

    return send_bytes(data, os.path.splitext(name)[0] + ".pdf", "application/pdf")


@app.post("/convert/excel-to-pdf")
def excel_to_pdf():
    if "file" not in request.files:
        return jsonify({"error": "No file provided (expected multipart field 'file')."}), 400

    upload = request.files["file"]
    name = secure_filename(upload.filename or "spreadsheet")
    ext = os.path.splitext(name)[1].lower()
    if ext not in EXCEL_EXT:
        return jsonify({"error": f"Unsupported file type '{ext or '?'}'. Upload a .xlsx, .xls, .ods or .csv."}), 415
    if not SOFFICE:
        return jsonify({"error": "LibreOffice is not installed on the conversion server."}), 503

    work_dir = tempfile.mkdtemp(prefix="imr_x2pdf_")
    try:
        src_path = os.path.join(work_dir, "input" + ext)
        upload.save(src_path)
        out_path = libreoffice_convert(src_path, work_dir, "pdf:calc_pdf_Export")
        with open(out_path, "rb") as fh:
            data = fh.read()
    except subprocess.TimeoutExpired:
        return jsonify({"error": "Conversion timed out. The spreadsheet may be too large."}), 504
    except Exception as exc:  # noqa: BLE001
        return jsonify({"error": str(exc)}), 500
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)

    return send_bytes(data, os.path.splitext(name)[0] + ".pdf", "application/pdf")


@app.post("/convert/pdf-to-word")
def pdf_to_word():
    if "file" not in request.files:
        return jsonify({"error": "No file provided (expected multipart field 'file')."}), 400

    upload = request.files["file"]
    name = secure_filename(upload.filename or "document.pdf")
    if os.path.splitext(name)[1].lower() != ".pdf":
        return jsonify({"error": "Please upload a .pdf file."}), 415
    if not (HAS_FQ_P2W or HAS_PDF2DOCX):
        return jsonify({"error": "The PDF-to-Word engine is not installed on the server."}), 503
    # engine=classic forces pdf2docx (kept for comparison / as an escape hatch)
    engine = (request.form.get("engine") or "fq").strip().lower()
    # scanned pages the browser already read with OCR: {page number: words, lines, table cells}
    ocr_spec = None
    raw_ocr = request.form.get("ocr")
    if raw_ocr:
        try:
            ocr_spec = {int(k): v for k, v in json.loads(raw_ocr).get("pages", {}).items()}
        except Exception:  # noqa: BLE001
            return jsonify({"error": "The OCR data sent with the PDF could not be read."}), 400

    try:
        pages = parse_pages(request.form.get("pages"))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400

    work_dir = tempfile.mkdtemp(prefix="imr_p2w_")
    try:
        pdf_path = os.path.join(work_dir, "input.pdf")
        docx_path = os.path.join(work_dir, "output.docx")
        upload.save(pdf_path)

        done = False
        if HAS_FQ_P2W and engine != "classic":
            try:
                _fq_pdf2word.convert(pdf_path, docx_path, pages=pages, ocr=ocr_spec)
                done = os.path.isfile(docx_path) and os.path.getsize(docx_path) > 0
            except Exception as exc:  # noqa: BLE001
                if "password" in str(exc).lower():
                    raise
                print(f"[pdf-to-word] fq engine failed, falling back to pdf2docx: {exc!r}", flush=True)
                done = False
        if not done:
            if not HAS_PDF2DOCX:
                raise RuntimeError("Could not convert this PDF.")
            cv = _Pdf2DocxConverter(pdf_path)
            try:
                cv.convert(docx_path, pages=pages)
            finally:
                cv.close()

        if not os.path.isfile(docx_path) or os.path.getsize(docx_path) == 0:
            raise RuntimeError("The converter produced an empty document.")
        with open(docx_path, "rb") as fh:
            data = fh.read()
    except Exception as exc:  # noqa: BLE001
        msg = str(exc)
        if "password" in msg.lower() or "encrypt" in msg.lower():
            msg = "This PDF is password-protected. Unlock it first."
        elif not msg:
            msg = "Could not convert this PDF."
        return jsonify({"error": msg}), 500
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)

    return send_bytes(data, os.path.splitext(name)[0] + ".docx", DOCX_MIME)


@app.post("/convert/pdf-to-powerpoint")
def pdf_to_powerpoint():
    if "file" not in request.files:
        return jsonify({"error": "No file provided (expected multipart field 'file')."}), 400

    upload = request.files["file"]
    name = secure_filename(upload.filename or "document.pdf")
    if os.path.splitext(name)[1].lower() != ".pdf":
        return jsonify({"error": "Please upload a .pdf file."}), 415
    if not (HAS_PPTX and HAS_COMPRESS):
        return jsonify({"error": "The PDF-to-PowerPoint engine (python-pptx / PyMuPDF) is not installed on the server."}), 503

    try:
        pages = parse_pages(request.form.get("pages"))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400

    raw = upload.read()
    try:
        data = pdf_to_pptx_bytes(raw, pages=pages)
    except Exception as exc:  # noqa: BLE001
        return jsonify({"error": str(exc) or "Could not convert this PDF."}), 500

    return send_bytes(data, os.path.splitext(name)[0] + ".pptx", PPTX_MIME)


@app.post("/convert/pdf-to-excel")
def pdf_to_excel():
    if "file" not in request.files:
        return jsonify({"error": "No file provided (expected multipart field 'file')."}), 400

    upload = request.files["file"]
    name = secure_filename(upload.filename or "document.pdf")
    if os.path.splitext(name)[1].lower() != ".pdf":
        return jsonify({"error": "Please upload a .pdf file."}), 415
    if not (HAS_XLSX and HAS_COMPRESS):
        return jsonify({"error": "The PDF-to-Excel engine (openpyxl / PyMuPDF) is not installed on the server."}), 503

    try:
        pages = parse_pages(request.form.get("pages"))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400

    raw = upload.read()
    try:
        data = pdf_to_xlsx_bytes(raw, pages=pages)
    except Exception as exc:  # noqa: BLE001
        return jsonify({"error": str(exc) or "Could not convert this PDF."}), 500

    return send_bytes(data, os.path.splitext(name)[0] + ".xlsx", XLSX_MIME)


@app.post("/pdf/unlock")
def pdf_unlock():
    if "file" not in request.files:
        return jsonify({"error": "No file provided (expected multipart field 'file')."}), 400

    upload = request.files["file"]
    name = secure_filename(upload.filename or "document.pdf")
    if os.path.splitext(name)[1].lower() != ".pdf":
        return jsonify({"error": "Please upload a .pdf file."}), 415
    if not HAS_PIKEPDF:
        return jsonify({"error": "The unlock engine (pikepdf) is not installed on the server."}), 503

    password = request.form.get("password", "") or ""
    raw = upload.read()

    try:
        # An owner-password-only PDF (restricted printing/copying but opens
        # freely) unlocks with an empty password. A PDF that needs a password
        # just to open needs the real one.
        src = pikepdf.open(io.BytesIO(raw), password=password)
    except pikepdf.PasswordError:
        if not password:
            return jsonify({"error": "This PDF is protected — enter its password.", "needsPassword": True}), 401
        return jsonify({"error": "Wrong password. Check it and try again.", "needsPassword": True}), 401
    except Exception as exc:  # noqa: BLE001
        return jsonify({"error": f"Could not read this PDF: {exc}"}), 400

    # A signed PDF's signature can't survive decryption (the byte range breaks),
    # so viewers would stamp "Signature Not Verified" over it. Strip it for a
    # clean result — unless the caller explicitly opts to keep it.
    keep_sig = (request.form.get("keepSignature", "") or "").lower() in ("1", "true", "yes")
    sigs_removed = 0
    if not keep_sig:
        try:
            sigs_removed = strip_signatures(src)
        except Exception:  # noqa: BLE001
            sigs_removed = 0

    try:
        out = io.BytesIO()
        # save() with no encryption argument writes a fully decrypted PDF with
        # every restriction removed.
        src.save(out, fix_metadata_version=True)
        src.close()
    except Exception as exc:  # noqa: BLE001
        return jsonify({"error": f"Could not remove the protection: {exc}"}), 500

    resp = send_bytes(out.getvalue(), os.path.splitext(name)[0] + "-unlocked.pdf", "application/pdf")
    resp.headers["X-Signatures-Removed"] = str(sigs_removed)
    return resp


@app.post("/pdf/protect")
def pdf_protect():
    if "file" not in request.files:
        return jsonify({"error": "No file provided (expected multipart field 'file')."}), 400

    upload = request.files["file"]
    name = secure_filename(upload.filename or "document.pdf")
    if os.path.splitext(name)[1].lower() != ".pdf":
        return jsonify({"error": "Please upload a .pdf file."}), 415
    if not HAS_PIKEPDF:
        return jsonify({"error": "The protect engine (pikepdf) is not installed on the server."}), 503

    password = request.form.get("password", "") or ""
    if not (4 <= len(password) <= 6):
        return jsonify({"error": "The password must be 4 to 6 characters."}), 400

    raw = upload.read()
    try:
        src = pikepdf.open(io.BytesIO(raw))
    except pikepdf.PasswordError:
        return jsonify({"error": "This PDF is already password-protected. Unlock it first."}), 400
    except Exception as exc:  # noqa: BLE001
        return jsonify({"error": f"Could not read this PDF: {exc}"}), 400

    try:
        out = io.BytesIO()
        # Same password to open and to change permissions. AES-256 (R=6).
        src.save(
            out,
            encryption=pikepdf.Encryption(owner=password, user=password, R=6),
            fix_metadata_version=True,
        )
        src.close()
    except Exception as exc:  # noqa: BLE001
        return jsonify({"error": f"Could not protect this PDF: {exc}"}), 500

    return send_bytes(out.getvalue(), os.path.splitext(name)[0] + "-protected.pdf", "application/pdf")


@app.post("/pdf/compress")
def pdf_compress():
    if "file" not in request.files:
        return jsonify({"error": "No file provided (expected multipart field 'file')."}), 400

    upload = request.files["file"]
    name = secure_filename(upload.filename or "document.pdf")
    if os.path.splitext(name)[1].lower() != ".pdf":
        return jsonify({"error": "Please upload a .pdf file."}), 415
    if not HAS_COMPRESS:
        return jsonify({"error": "The compression engine (PyMuPDF) is not installed on the server."}), 503

    level = (request.form.get("level", "medium") or "medium").lower()
    if level not in COMPRESS_LEVELS:
        level = "medium"

    target_bytes = None
    spec = (request.form.get("targetKb", "") or "").strip()
    if spec:
        try:
            target_bytes = max(1, int(float(spec) * 1024))
        except ValueError:
            return jsonify({"error": f"Invalid target size: {spec}"}), 400

    raw = upload.read()
    original = len(raw)
    try:
        out, note = compress_pdf(raw, level=level, target_bytes=target_bytes)
    except Exception as exc:  # noqa: BLE001
        return jsonify({"error": f"Could not compress this PDF: {exc}"}), 500

    reduction = round((1 - len(out) / original) * 100, 1) if original and len(out) < original else 0.0
    resp = send_bytes(out, os.path.splitext(name)[0] + "-compressed.pdf", "application/pdf")
    resp.headers["X-Original-Size"] = str(original)
    resp.headers["X-Compressed-Size"] = str(len(out))
    resp.headers["X-Reduction"] = str(reduction)
    # HTTP header values must be Latin-1 — the note text may contain an em dash.
    resp.headers["X-Compression-Note"] = note.encode("ascii", "replace").decode("ascii")
    return resp


@app.post("/pdf/fill-sign")
def pdf_fill_sign():
    """Stamp typed text and signature images onto a PDF (PyMuPDF).

    JSON body:
        pdf          base64 of the source PDF
        form_fields  [{ page, x, y, value, fontsize? }]        (page is 0-based)
        signatures   [{ page, x, y, width, height, image }]    (image = data URL)
    Returns { status, modifiedPdf(base64) }.
    """
    if not HAS_COMPRESS:
        return jsonify({"error": "The PDF engine (PyMuPDF) is not installed on the server."}), 503

    data = request.get_json(silent=True) or {}
    if "pdf" not in data:
        return jsonify({"error": "No PDF data provided."}), 400
    try:
        pdf_bytes = base64.b64decode(data["pdf"])
    except Exception:  # noqa: BLE001
        return jsonify({"error": "Invalid PDF data."}), 400

    try:
        doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    except Exception as exc:  # noqa: BLE001
        return jsonify({"error": f"Could not read this PDF: {exc}"}), 400

    try:
        for field in data.get("form_fields", []) or []:
            page_no = int(field.get("page", 0))
            if 0 <= page_no < doc.page_count:
                doc[page_no].insert_text(
                    (float(field["x"]), float(field["y"])),
                    str(field.get("value", "")),
                    fontsize=float(field.get("fontsize", 12)),
                    color=(0, 0, 0),
                )

        for sig in data.get("signatures", []) or []:
            page_no = int(sig.get("page", 0))
            if not (0 <= page_no < doc.page_count):
                continue
            src = sig.get("image", "")
            raw = base64.b64decode(src.split(",", 1)[1] if "," in src else src)
            img = _PILImage.open(io.BytesIO(raw))
            buf = io.BytesIO()
            img.save(buf, format="PNG")
            x, y = float(sig["x"]), float(sig["y"])
            doc[page_no].insert_image(
                pymupdf.Rect(x, y, x + float(sig["width"]), y + float(sig["height"])),
                stream=buf.getvalue(),
            )

        out = doc.tobytes(deflate=True)
        doc.close()
    except Exception as exc:  # noqa: BLE001
        return jsonify({"error": f"Could not process this PDF: {exc}"}), 500

    return jsonify({
        "status": "success",
        "message": "PDF filled and signed successfully",
        "modifiedPdf": base64.b64encode(out).decode("ascii"),
    })


# --------------------------------------------------------------------------- #
#  AI upscale / enhance — background jobs with progress
#
#  POST   /image/upscale                file + scale (1 = enhance, 2, 4) -> 202 { job }
#  GET    /image/upscale/<job>          -> { state, progress, ... }
#  GET    /image/upscale/<job>/result   -> the image (then deleted from the server)
#  DELETE /image/upscale/<job>          -> cancel
#
#  A job can take up to ~1 minute on CPU, longer than a request should wait,
#  so it runs in a background thread and the page polls for progress. Status
#  lives on disk so any gunicorn worker can answer the poll.
# --------------------------------------------------------------------------- #

UPSCALE_DIR = os.path.join(tempfile.gettempdir(), "fq_upscale_jobs")
_UPSCALE_SLOT = threading.Semaphore(1)  # one AI job at a time per worker process
_JOB_RE = re.compile(r"^[0-9a-f]{32}$")
UPSCALE_MAX_INPUT_PX = 50_000_000


def _job_file(job_id, name):
    return os.path.join(UPSCALE_DIR, job_id, name)


def _write_status(job_id, **status):
    path = _job_file(job_id, "status.json")
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(status, fh)
    os.replace(tmp, path)


def _read_status(job_id):
    try:
        with open(_job_file(job_id, "status.json"), encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return None


def _cleanup_upscale_jobs(max_age=1800):
    try:
        now = time.time()
        for name in os.listdir(UPSCALE_DIR):
            d = os.path.join(UPSCALE_DIR, name)
            if os.path.isdir(d) and now - os.path.getmtime(d) > max_age:
                shutil.rmtree(d, ignore_errors=True)
    except OSError:
        pass


def _run_upscale_job(job_id, img, scale, fmt, meta):
    cancelled = lambda: os.path.exists(_job_file(job_id, "cancel"))  # noqa: E731
    try:
        with _UPSCALE_SLOT:
            if cancelled():
                raise RuntimeError("cancelled")
            started = time.time()
            last = [-1.0]

            def progress(p):
                if p - last[0] >= 0.02 or p >= 1:
                    last[0] = p
                    _write_status(job_id, **{**meta, "state": "running", "progress": round(p, 3), "started": started})

            progress(0)
            result, capped = _upscale.enhance(img, scale, progress=progress, cancelled=cancelled)
            ext, params, mime = {
                "jpg": (".jpg", [_cv2.IMWRITE_JPEG_QUALITY, 95], "image/jpeg"),
                "webp": (".webp", [_cv2.IMWRITE_WEBP_QUALITY, 95], "image/webp"),
                "png": (".png", [_cv2.IMWRITE_PNG_COMPRESSION, 3], "image/png"),
            }[fmt]
            ok, buf = _cv2.imencode(ext, result, params)
            if not ok:
                raise RuntimeError("Could not encode the result.")
            with open(_job_file(job_id, "result" + ext), "wb") as fh:
                fh.write(buf.tobytes())
            _write_status(job_id, **{
                **meta, "state": "done", "progress": 1, "ext": ext, "mime": mime, "bytes": int(buf.size),
                "outWidth": int(result.shape[1]), "outHeight": int(result.shape[0]), "capped": bool(capped),
                "seconds": round(time.time() - started, 1),
            })
    except Exception as exc:  # noqa: BLE001
        msg = str(exc) or "Upscaling failed."
        _write_status(job_id, **{**meta, "state": "cancelled" if msg == "cancelled" else "error", "error": msg})


@app.post("/image/upscale")
def image_upscale():
    if not HAS_UPSCALE:
        return jsonify({"error": "The AI upscaler is not installed on the server."}), 503
    if "file" not in request.files:
        return jsonify({"error": "No image provided (expected multipart field 'file')."}), 400
    try:
        scale = int(request.form.get("scale", "2"))
    except ValueError:
        scale = 0
    if scale not in (1, 2, 4):
        return jsonify({"error": "Scale must be 1, 2 or 4."}), 400

    try:
        im = _UpImage.open(io.BytesIO(request.files["file"].read()))
        if im.width * im.height > UPSCALE_MAX_INPUT_PX:
            return jsonify({"error": "This image is too large (over 50 megapixels)."}), 413
        src_format = (im.format or "").upper()
        im = _UpImageOps.exif_transpose(im)  # phone photos: apply the rotation tag
        has_alpha = im.mode in ("RGBA", "LA", "PA") or (im.mode == "P" and "transparency" in im.info)
        im = im.convert("RGBA" if has_alpha else "RGB")
        import numpy as np  # noqa: PLC0415

        arr = np.asarray(im)
        img = _cv2.cvtColor(arr, _cv2.COLOR_RGBA2BGRA if has_alpha else _cv2.COLOR_RGB2BGR)
    except Exception:  # noqa: BLE001
        return jsonify({"error": "This file couldn't be read as an image (JPG, PNG or WebP)."}), 415

    fmt = "png" if has_alpha or src_format in ("PNG", "BMP", "TIFF", "GIF") else ("webp" if src_format == "WEBP" else "jpg")
    h, w = img.shape[:2]
    (ow, oh), _model, capped = _upscale.plan(w, h, scale)
    meta = {"width": w, "height": h, "scale": scale, "outWidth": ow, "outHeight": oh, "capped": capped,
            "modelPixels": _model[0] * _model[1]}

    os.makedirs(UPSCALE_DIR, exist_ok=True)
    _cleanup_upscale_jobs()
    job_id = uuid.uuid4().hex
    os.makedirs(os.path.join(UPSCALE_DIR, job_id))
    _write_status(job_id, state="queued", progress=0, **meta)
    threading.Thread(target=_run_upscale_job, args=(job_id, img, scale, fmt, meta), daemon=True).start()
    return jsonify({"job": job_id, **meta}), 202


@app.get("/image/upscale/<job_id>")
def image_upscale_status(job_id):
    if not _JOB_RE.match(job_id):
        return jsonify({"error": "Unknown job."}), 404
    status = _read_status(job_id)
    if status is None:
        return jsonify({"error": "This job has expired — please start again."}), 404
    return jsonify(status)


@app.get("/image/upscale/<job_id>/result")
def image_upscale_result(job_id):
    if not _JOB_RE.match(job_id):
        return jsonify({"error": "Unknown job."}), 404
    status = _read_status(job_id)
    if not status or status.get("state") != "done":
        return jsonify({"error": "The result isn't ready."}), 409
    path = _job_file(job_id, "result" + status["ext"])
    try:
        with open(path, "rb") as fh:
            data = fh.read()
    except OSError:
        return jsonify({"error": "This job has expired — please start again."}), 404
    shutil.rmtree(os.path.join(UPSCALE_DIR, job_id), ignore_errors=True)  # nothing kept
    return send_bytes(data, "upscaled" + status["ext"], status["mime"])


@app.delete("/image/upscale/<job_id>")
def image_upscale_cancel(job_id):
    if _JOB_RE.match(job_id) and os.path.isdir(os.path.join(UPSCALE_DIR, job_id)):
        with open(_job_file(job_id, "cancel"), "w", encoding="utf-8") as fh:
            fh.write("1")
    return jsonify({"ok": True})


# --------------------------------------------------------------------------- #
#  Remove Watermark — fully automatic (photos)
#
#  POST   /image/watermark/auto               file -> 202 { job }
#  GET    /image/watermark/auto/<job>         -> { state, progress, message, found, ... }
#  GET    /image/watermark/auto/<job>/mask    -> PNG, white = what was changed
#  GET    /image/watermark/auto/<job>/result  -> the cleaned image (job then deleted)
#  DELETE /image/watermark/auto/<job>         -> cancel
#
#  Same job machinery as the upscaler (status on disk, one AI job at a time).
#  When nothing is found the job ends with found=false and no result, and the
#  page lets the user mark the watermark by hand.
# --------------------------------------------------------------------------- #

WM_MAX_INPUT_PX = 40_000_000


def _run_wm_job(job_id, img, alpha_ch, fmt, meta):
    cancelled = lambda: os.path.exists(_job_file(job_id, "cancel"))  # noqa: E731
    try:
        with _UPSCALE_SLOT:
            if cancelled():
                raise RuntimeError("cancelled")
            started = time.time()
            last = [-1.0]

            def progress(p, message=""):
                if cancelled():
                    raise RuntimeError("cancelled")
                if p - last[0] >= 0.02 or p >= 1:
                    last[0] = p
                    _write_status(job_id, **{**meta, "state": "running", "progress": round(p, 3),
                                             "message": message, "started": started})

            progress(0, "Finding the watermark…")
            out, mask = _wm_auto.clean(img, progress=progress)
            if out is None:
                _write_status(job_id, **{**meta, "state": "done", "progress": 1, "found": False,
                                         "seconds": round(time.time() - started, 1)})
                return
            if alpha_ch is not None:
                out = _cv2.merge([*_cv2.split(out), alpha_ch])
            ext, params, mime = {
                "jpg": (".jpg", [_cv2.IMWRITE_JPEG_QUALITY, 95], "image/jpeg"),
                "webp": (".webp", [_cv2.IMWRITE_WEBP_QUALITY, 95], "image/webp"),
                "png": (".png", [_cv2.IMWRITE_PNG_COMPRESSION, 3], "image/png"),
            }[fmt]
            ok, buf = _cv2.imencode(ext, out, params)
            ok2, mbuf = _cv2.imencode(".png", mask)
            if not (ok and ok2):
                raise RuntimeError("Could not encode the result.")
            with open(_job_file(job_id, "mask.png"), "wb") as fh:
                fh.write(mbuf.tobytes())
            with open(_job_file(job_id, "result" + ext), "wb") as fh:
                fh.write(buf.tobytes())
            _write_status(job_id, **{
                **meta, "state": "done", "progress": 1, "found": True, "ext": ext, "mime": mime,
                "seconds": round(time.time() - started, 1),
            })
    except Exception as exc:  # noqa: BLE001
        msg = str(exc) or "Watermark removal failed."
        _write_status(job_id, **{**meta, "state": "cancelled" if msg == "cancelled" else "error", "error": msg})


@app.post("/image/watermark/auto")
def image_watermark_auto():
    if not HAS_WM_AUTO:
        return jsonify({"error": "Automatic watermark removal is not installed on the server."}), 503
    if "file" not in request.files:
        return jsonify({"error": "No image provided (expected multipart field 'file')."}), 400
    import numpy as np  # noqa: PLC0415

    try:
        im = _UpImage.open(io.BytesIO(request.files["file"].read()))
        if im.width * im.height > WM_MAX_INPUT_PX:
            return jsonify({"error": "This image is too large (over 40 megapixels)."}), 413
        src_format = (im.format or "").upper()
        im = _UpImageOps.exif_transpose(im)
        has_alpha = im.mode in ("RGBA", "LA", "PA") or (im.mode == "P" and "transparency" in im.info)
        im = im.convert("RGBA" if has_alpha else "RGB")
        arr = np.asarray(im)
        img = _cv2.cvtColor(arr[:, :, :3], _cv2.COLOR_RGB2BGR)
        alpha_ch = np.ascontiguousarray(arr[:, :, 3]) if has_alpha else None
    except Exception:  # noqa: BLE001
        return jsonify({"error": "This file couldn't be read as an image (JPG, PNG or WebP)."}), 415

    fmt = "png" if has_alpha or src_format in ("PNG", "BMP", "TIFF", "GIF") else ("webp" if src_format == "WEBP" else "jpg")
    h, w = img.shape[:2]
    meta = {"width": w, "height": h}
    os.makedirs(UPSCALE_DIR, exist_ok=True)
    _cleanup_upscale_jobs()
    job_id = uuid.uuid4().hex
    os.makedirs(os.path.join(UPSCALE_DIR, job_id))
    _write_status(job_id, state="queued", progress=0, **meta)
    threading.Thread(target=_run_wm_job, args=(job_id, img, alpha_ch, fmt, meta), daemon=True).start()
    return jsonify({"job": job_id, **meta}), 202


@app.get("/image/watermark/auto/<job_id>")
def image_watermark_auto_status(job_id):
    return image_upscale_status(job_id)


@app.get("/image/watermark/auto/<job_id>/mask")
def image_watermark_auto_mask(job_id):
    if not _JOB_RE.match(job_id):
        return jsonify({"error": "Unknown job."}), 404
    try:
        with open(_job_file(job_id, "mask.png"), "rb") as fh:
            data = fh.read()
    except OSError:
        return jsonify({"error": "No mask for this job."}), 404
    return send_bytes(data, "mask.png", "image/png")


@app.get("/image/watermark/auto/<job_id>/result")
def image_watermark_auto_result(job_id):
    if not _JOB_RE.match(job_id):
        return jsonify({"error": "Unknown job."}), 404
    status = _read_status(job_id)
    if not status or status.get("state") != "done" or not status.get("found"):
        return jsonify({"error": "The result isn't ready."}), 409
    try:
        with open(_job_file(job_id, "result" + status["ext"]), "rb") as fh:
            data = fh.read()
    except OSError:
        return jsonify({"error": "This job has expired — please start again."}), 404
    shutil.rmtree(os.path.join(UPSCALE_DIR, job_id), ignore_errors=True)  # nothing kept
    return send_bytes(data, "no-watermark" + status["ext"], status["mime"])


@app.delete("/image/watermark/auto/<job_id>")
def image_watermark_auto_cancel(job_id):
    if _JOB_RE.match(job_id) and os.path.isdir(os.path.join(UPSCALE_DIR, job_id)):
        if (_read_status(job_id) or {}).get("state") in ("done", "error", "cancelled"):
            shutil.rmtree(os.path.join(UPSCALE_DIR, job_id), ignore_errors=True)
        else:
            with open(_job_file(job_id, "cancel"), "w", encoding="utf-8") as fh:
                fh.write("1")
    return jsonify({"ok": True})


# One LaMa run at a time per worker process: it uses both CPU threads for ~5 s.
_inpaint_sem = threading.Semaphore(1)
INPAINT_MAX_SIDE = 2048


@app.post("/image/inpaint")
def image_inpaint():
    """
    Remove Watermark, High quality: repaint the masked part of ONE crop.
    Fields: 'image' (PNG/JPG crop) and 'mask' (PNG, white = repaint).
    Returns the crop as PNG with only the masked pixels changed. Nothing kept.
    """
    if not HAS_INPAINT:
        return jsonify({"error": "AI watermark removal is not installed on the server."}), 503
    if "image" not in request.files or "mask" not in request.files:
        return jsonify({"error": "Send the crop as 'image' and the mask as 'mask'."}), 400
    import numpy as np  # noqa: PLC0415

    cv = _inpaint.cv2

    try:
        img = cv.imdecode(np.frombuffer(request.files["image"].read(), np.uint8), cv.IMREAD_COLOR)
        mask = cv.imdecode(np.frombuffer(request.files["mask"].read(), np.uint8), cv.IMREAD_UNCHANGED)
    except Exception:  # noqa: BLE001
        img = mask = None
    if img is None or mask is None:
        return jsonify({"error": "The image or mask couldn't be read."}), 415
    if mask.ndim == 3:
        # a transparent canvas where painted = opaque, or white-on-black
        if mask.shape[2] == 4 and mask[:, :, 3].min() < 255:
            mask = mask[:, :, 3]
        else:
            mask = mask[:, :, :3].max(axis=2)
    h, w = img.shape[:2]
    if max(h, w) > INPAINT_MAX_SIDE:
        return jsonify({"error": f"Send crops of at most {INPAINT_MAX_SIDE} px."}), 413
    if mask.shape[:2] != (h, w):
        mask = cv.resize(mask, (w, h), interpolation=cv.INTER_NEAREST)

    if not _inpaint_sem.acquire(timeout=120):
        return jsonify({"error": "The server is busy — please try again in a moment."}), 503
    try:
        out = _inpaint.inpaint(img, mask)
    except Exception as exc:  # noqa: BLE001
        return jsonify({"error": f"Inpainting failed: {exc}"}), 500
    finally:
        _inpaint_sem.release()
    ok, buf = cv.imencode(".png", out)
    if not ok:
        return jsonify({"error": "Could not encode the result."}), 500
    return send_bytes(buf.tobytes(), "inpainted.png", "image/png")


if __name__ == "__main__":
    print(f"LibreOffice : {SOFFICE or 'NOT FOUND'}")
    print(f"pdf->word   : {'fq engine' if HAS_FQ_P2W else 'fq engine NOT LOADED'} (+ pdf2docx {'ok' if HAS_PDF2DOCX else 'NOT INSTALLED'})")
    print(f"pikepdf     : {'ok' if HAS_PIKEPDF else 'NOT INSTALLED'}")
    print(f"python-pptx : {'ok' if HAS_PPTX else 'NOT INSTALLED'}")
    print(f"openpyxl    : {'ok' if HAS_XLSX else 'NOT INSTALLED'}")
    print(f"AI upscale  : {'ok' if HAS_UPSCALE else 'NOT AVAILABLE (models/realesr-general-x4v3.onnx + opencv)'}")
    print(f"AI inpaint  : {'ok' if HAS_INPAINT else 'NOT AVAILABLE (models/lama_fp32.onnx + onnxruntime — run fetch_inpaint_model.py)'}")
    print(f"AI watermark: {'ok' if HAS_WM_AUTO else 'NOT AVAILABLE (run fetch_watermark_models.py)'}")
    # localhost only, no debugger — this process shells out to converters.
    app.run(host="127.0.0.1", port=int(os.environ.get("PORT", 5000)), debug=False)
