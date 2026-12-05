# Third-party sources

The JavaScript modules reimplement the protocols formerly provided by the
bundled Python adapters. Protocol references:

- yang0/chatgpt2api-dsh: Platform password/TOTP authentication.
- basketikun/chatgpt2api: PKCE and Sentinel token construction (MIT;
  original notice retained in THIRD_PARTY_LICENSE.txt).
- chatgpt2api-native: Web conversation, proof-of-work, challenge, image
  upload, generation, download and mask operations.
- yang0/magpie-gptfree: Codex browser OAuth parameters and pool design.

Runtime dependencies: tough-cookie for cookie scope, undici for explicit
Node HTTP proxies, pngjs for PNG masks, and image-size for image dimensions.
Their licenses accompany their packages. No Python runtime is used.
