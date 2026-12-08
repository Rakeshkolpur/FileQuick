# MI-GAN inpainting model (Remove Watermark, in-browser engine)

- File: `migan_pipeline_v2.onnx` (28 MB) from https://huggingface.co/andraniksargsyan/migan
  (SHA-256 6f1f3530a1a2324b19752018ce756088b07973cda8d7d890034ace5c8a48c40b)
- Model: MI-GAN — "A Simple Baseline for Image Inpainting on Mobile Devices" (ICCV 2023),
  Picsart AI Research — https://github.com/Picsart-AI-Research/MI-GAN
- License: MIT (see LICENSE in this folder).

Inputs: `image` uint8 [1,3,H,W] RGB, `mask` uint8 [1,1,H,W] (255 = keep, 0 = fill).
Output: `result` uint8 [1,3,H,W]. Used by `src/lib/aiInpaint.js`.
