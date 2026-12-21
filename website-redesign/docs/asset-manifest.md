# Graffiti redesign asset manifest

The original files in `website/` remain unchanged. The redesign copies them into `public/`.

## Effect recordings

The six supplied recordings are integrated as lazy, visibility-gated `<video>` elements. No FFmpeg installation was available in the worker, so the source files remain unchanged and no trim/encode derivatives are claimed.

| Source | Selected range | Output |
| --- | --- | --- |
| Space ball.mp4 | Full source (range not measurable without ffprobe) | `public/effects/Space ball.mp4` |
| Gravity lens.mp4 | Full source (range not measurable without ffprobe) | `public/effects/Gravity lens.mp4` |
| Glass lens.mp4 | Full source (range not measurable without ffprobe) | `public/effects/Glass lens.mp4` |
| Depth parallax.mp4 | Full source (range not measurable without ffprobe) | `public/effects/Depth parallax.mp4` |
| Cursor reveal.mp4 | Full source (range not measurable without ffprobe) | `public/effects/Cursor reveal.mp4` |
| Brick outline.mp4 | Full source (range not measurable without ffprobe) | `public/effects/Brick outline.mp4` |

Only the selected recording is mounted; it uses `preload="metadata"` after the effects section enters view.

The presentation order is intentionally: **Cursor reveal → Glass lens → Depth parallax → Gravity lens → Brick outline → Space ball**.

## Gallery and model

- `public/gallery/gallery-687040847e79317109d01c56117af16628f95e6cde2148ec984e09d1b2cee8d9.png` is the supplied final collage.
- The four neighboring source images move into the Gallery composition on scroll, then the supplied collage resolves over them.
- `public/models/model.glb` is the existing model copied unchanged from the original site's public assets.
- `public/logos/logo_transparent.png` is the exact existing logo copied unchanged.
- `public/cursor/taming-arrow-cursor.png` is a cropped, background-removed arrow from the user-supplied Taming IO cursor reference. The title, hand, and footer text from the reference are not used.

The hero uses no supplied wallpaper image. Its alternate signal poster is authored in `src/components/HeroMotionAlt.astro`, with a vertical hollow GRAFFITI outline, a faint gold echo, a small reticle, and a restrained pointer-driven trace. It is brand illustration rather than a product recording. No Noomo imagery or logo was copied; the supplied Graffiti logo remains unchanged.

## Verified destinations

- `downloads/Graffiti_2.5.0_x64-setup.exe` is the tracked Version 2.5 (Graffiti wall) NSIS installer, copied from the Tauri release bundle. Its measured size is 9,151,240 bytes (8.73 MiB / 9.15 MB). Like 2.0, setup downloads depth_model.onnx from `/depth/`.
- `downloads/Graffiti_2.0.0_x64-setup.exe` is the tracked Version 2.0 NSIS installer, copied from the Tauri release bundle. Its measured size is 9,131,874 bytes (8.71 MiB / 9.13 MB). It does not contain depth_model.onnx: setup downloads it from `/depth/` (parts and manifest written into `dist/depth/` by `scripts/split-depth-model.mjs` during the build).
- `downloads/Graffiti_1.0.0_x64-setup.exe` is the tracked Version 1.0 NSIS installer (the November 16 build). Its measured size is 100,346,054 bytes (95.70 MiB / 100.35 MB).
- The website's latest-version button and Version 2.5 link point to `https://github.com/Klaaav/Graffiti/raw/refs/heads/master/downloads/Graffiti_2.5.0_x64-setup.exe`; the Version 2.0 and 1.0 links point to the `Graffiti_2.0.0_x64-setup.exe` and `Graffiti_1.0.0_x64-setup.exe` files beside it.
- Feedback is backed by the same-origin Worker/D1 API; the public list renders safely below the existing form with category, rating, and thumbs voting, while the standalone Tauri admin app handles review state and classification.
