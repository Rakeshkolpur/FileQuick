"""
Download the watermark DETECTOR used by watermark_detect.py / watermark_auto.py
(run at Docker build time — the files are too big for git).

Default: Florence-2-base-ft (Microsoft, MIT licence) as ONNX from
onnx-community — fp32 vision encoder (accuracy) + int8 text parts (speed),
~590 MB total.

Optional, with --yolo (or env FQ_FETCH_WM_YOLO=1): a YOLO11 watermark
detector (11 MB, much faster and tighter boxes) — LICENCE IS AGPL-3.0, only
enable it after deciding that is acceptable for this server.

Every file is pinned to a commit and checked against its SHA-256, so the build
fails loudly instead of shipping a different file.

    python fetch_watermark_models.py          # -> models/florence2/*
    python fetch_watermark_models.py --yolo   # + models/watermark_yolo.onnx
"""
import hashlib
import os
import sys
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))

FLORENCE_COMMIT = "e88a44eaf3791a35eae0c5a47b3dbcd36e67eb6f"
FLORENCE = f"https://huggingface.co/onnx-community/Florence-2-base-ft/resolve/{FLORENCE_COMMIT}/"
YOLO_COMMIT = "7ff5f79c5d6c2b72b5be446eff47c7e2c4eede13"
YOLO = f"https://huggingface.co/ayan4m1/Watermark-Detection-YOLO11-ONNX/resolve/{YOLO_COMMIT}/"

# (url, destination relative to this folder, sha256)
FILES = [
    (FLORENCE + "onnx/vision_encoder.onnx", "models/florence2/vision_encoder.onnx",
     "d67258cdfdebfa21285dad9e7bd4bd99725236d0aaef9e474a1b24a6ec471351"),
    (FLORENCE + "onnx/encoder_model_int8.onnx", "models/florence2/encoder_model.onnx",
     "f4ad7a68f1fb875d3bcf735ea14a7021b7ba7e83baf7cf10289881b4ed6d9b85"),
    (FLORENCE + "onnx/decoder_model_merged_int8.onnx", "models/florence2/decoder_model_merged.onnx",
     "f22f52f980c33df0efa15932c2f3db6d9d3595ce6387eca938b8cfe23dc4c641"),
    (FLORENCE + "onnx/embed_tokens_int8.onnx", "models/florence2/embed_tokens.onnx",
     "6b2258db1c8ee9b160576ccde3cd3814d83a2edaed0dd1c6ca9ff3c38fa62214"),
    (FLORENCE + "tokenizer.json", "models/florence2/tokenizer.json",
     "d69dcdb2323e124ac4f800cb9863ddccea0d7bb11e16125e8df3bd60f2f8aeac"),
]
YOLO_FILES = [
    (YOLO + "onnx/model.onnx", "models/watermark_yolo.onnx",
     "f3638870eedb2ac4ea202d25da35ac2ae520ba33d572479d1d9cfc671aaa253e"),
]


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def fetch(url, rel, want):
    dest = os.path.join(HERE, *rel.split("/"))
    name = os.path.basename(dest)
    if os.path.isfile(dest) and sha256(dest) == want:
        print(f"{name} already present")
        return True
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    tmp = dest + ".part"
    print(f"downloading {url}")
    urllib.request.urlretrieve(url, tmp)
    got = sha256(tmp)
    if got != want:
        os.remove(tmp)
        print(f"checksum mismatch for {name}: {got}", file=sys.stderr)
        return False
    os.replace(tmp, dest)
    print(f"{name} ok")
    return True


def main():
    files = list(FILES)
    if "--yolo" in sys.argv or os.environ.get("FQ_FETCH_WM_YOLO") == "1":
        files += YOLO_FILES
    ok = all([fetch(*f) for f in files])
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
