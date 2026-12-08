"""
Download the LaMa inpainting model used by inpaint_engine.py (run at Docker
build time — the file is 208 MB, too big for git).

Source: https://huggingface.co/Carve/LaMa-ONNX (Apache-2.0), pinned to a
commit and checked against its SHA-256, so the build fails loudly instead of
shipping a different file.

    python fetch_inpaint_model.py            # -> models/lama_fp32.onnx
"""
import hashlib
import os
import sys
import urllib.request

COMMIT = "c3c0c9e468934d62e79c329e35d82dd09ff8c444"
URL = f"https://huggingface.co/Carve/LaMa-ONNX/resolve/{COMMIT}/lama_fp32.onnx"
SHA256 = "1faef5301d78db7dda502fe59966957ec4b79dd64e16f03ed96913c7a4eb68d6"
DEST = os.path.join(os.path.dirname(os.path.abspath(__file__)), "models", "lama_fp32.onnx")


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main():
    if os.path.isfile(DEST) and sha256(DEST) == SHA256:
        print("lama_fp32.onnx already present")
        return 0
    os.makedirs(os.path.dirname(DEST), exist_ok=True)
    tmp = DEST + ".part"
    print(f"downloading {URL}")
    urllib.request.urlretrieve(URL, tmp)
    got = sha256(tmp)
    if got != SHA256:
        os.remove(tmp)
        print(f"checksum mismatch: {got}", file=sys.stderr)
        return 1
    os.replace(tmp, DEST)
    print("lama_fp32.onnx ok")
    return 0


if __name__ == "__main__":
    sys.exit(main())
