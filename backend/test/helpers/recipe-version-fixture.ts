/**
 * Production compute policy version 4 points at the signed v0.1.16 CUDA image (sha256:5c2e233a...).
 * `COMPUTE_RUNTIME_IMAGE`, when read by these tests, is a separate pin; `CUDA_REF` remains
 * an opaque fixture value.
 * `test/fixtures/nemar-recipe-version.json` records the v0.1.12 CPU image's print (frozen),
 * `nemar-recipe-version-v0.1.14.json` the signed v0.1.14 CPU image's, and
 * `nemar-recipe-version-v0.1.16-cuda.json` the signed v0.1.16 CUDA image's manifest print.
 */

export const CUDA_REF =
  "ghcr.io/nemarorg/nemar-python@sha256:07024ff88265a5d6433636c4bcb60d6023cba3754d83af27c222a141d7d696e3";

export const CUDA_DIGEST = CUDA_REF.slice(CUDA_REF.indexOf("@") + 1);
