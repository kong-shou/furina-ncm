# FurinaNCM · HQ Layered Visual Assets — MANIFEST

Status: done

- Date: 2026-12-29
- Scope: 200% HQ visual asset generation + local Python finishing (matting, seamless tiling, normal map, cover crop)
- Output dir: `<repo>\assets\hq\`
- Synced dir: `<repo>\public\assets\` (byte-identical copies)
- Pipeline: `assets/hq/process_hq_assets.py` (`clouds` / `caustics` / `cover` / `all`)
- Self-check: `assets/hq/verify_hq_assets.py` → **RESULT: ALL CHECKS PASSED** (exit 0)

## 1. Deliverables (4 sets, 5 final WebP)

| Set | Raw source (assets/hq) | Final asset | Size | Format / mode | Bytes | SHA-256 (prefix) | Destinations |
|---|---|---|---|---|---|---|---|
| 1. Hero cumulus sky layer | `clouds_hero_raw.png` 2048×1152, 2,624,228 B | `clouds_hero.webp` | 1600×900 | WebP RGBA (lossy q93, method 6, alpha_quality 100) | 193,920 | `0d6f9271396f` | `assets/hq/`, `public/assets/` |
| 2. Cirrus parallax layer | `clouds_cirrus_raw.png` 2048×1152, 3,319,327 B | `clouds_cirrus.webp` | 1600×600 | WebP RGBA (lossy q93, method 6, alpha_quality 100) | 300,504 | `106677d7c28a` | `assets/hq/`, `public/assets/` |
| 3a. Sun caustics seamless tile | `water_caustics_hq_raw.png` 1536×1536, 3,630,809 B | `water_caustics_1024.webp` | 1024×1024 | WebP RGB neutral gray (lossy q94, method 6) | 210,268 | `146245d5d95d` | `assets/hq/`, `public/assets/` |
| 3b. Caustics tangent normal | derived from 3a | `water_normal_1024.webp` | 1024×1024 | WebP RGB **lossless** (keeps unit vectors) | 186,502 | `c6b87cfb2167` | `assets/hq/`, `public/assets/` |
| 4. Default album cover | `furina_cover_clean_raw.png` 1536×1536, 4,053,297 B | `default_cover.webp` | 768×768 | WebP RGB (lossy q93, method 6) | 231,200 | `321ecde4a5aa` | `assets/hq/`, `assets/default_cover.webp` (overwritten), `public/assets/` |

Full SHA-256:

```
0D6F9271396FF01547B8FD1DD1838088F0871CF7129E4E61020D7A9C27192A2C  clouds_hero.webp
106677D7C28A3DE4303BAAE523CF86FC430AB3C37EAA3811E3675DA601272F89  clouds_cirrus.webp
146245D5D95D697B0A27D6CE8102634240436EBA128B4A3F49F4D9C6028E0F8F  water_caustics_1024.webp
C6B87CFB21676F7547DEBF454D0480C02F29900AD92FA79023296863523A5662  water_normal_1024.webp
321ECDE4A5AA41F3E302DFD09441A35ED3D56B80E4D3188A0DF7DFC70087BE27  default_cover.webp
```

Every `public/assets/<name>` copy was hash-verified identical to `assets/hq/<name>`; `assets/default_cover.webp` is identical to `assets/hq/default_cover.webp`.

## 2. Processing notes

### Set 1 — `clouds_hero.webp` (1600×900, 193,920 B)
- Raw: 2048×1152 AI sky (Shinkai × Fontaine look): towering sunlit white cumulus lower-left, softer secondary cloud cluster on the right, clean pure-blue sky background, no ground/sea/objects.
- Matte: robust polynomial + local normalized-convolution sky field `B` (R residual std 1.65 on sky seeds) → `alpha = smoothstep(0.045, 0.40, blur0.6((R−B_R)/(250−B_R)))`; foreground colour unmixed `F = (C − (1−α)B)/α`; edge rim-light despill `F ← F + 1.0·(1−α)^1.2·(250,252,255)` (removes blue outline over pale backgrounds, adds sunlit rim over sky); low-alpha colour stabilised to cool cloud white (246,250,255).
- Left/right edges eased to alpha 0 over 29 raw px; premultiplied-alpha LANCZOS resize to 1600×900. Bottom row is intentionally opaque: the cloud tower is anchored at the bottom frame edge of the sky viewport.
- Alpha (decoded WebP): fully transparent 55.4 %, partial 10.6 %, opaque 33.9 %. Top 8 rows alpha = 0. RGB under α=0 is cloud white (mean 249.9). Partial-alpha mean (B−R) = 48.8 (raw sky spill 130–160).

### Set 2 — `clouds_cirrus.webp` (1600×600, 300,504 B)
- Raw: 2048×1152 wispy feather-like cirrus streaks on pure blue sky.
- Same matte with `t0=0.05, t1=0.52`, rim whiten `0.9·(1−α)^1.3`; central 2048×768 band (y0=168) → 1600×600; soft fade to alpha 0 on all four sides (x 56 px, top 26 px, bottom 34 px in raw space).
- Alpha (decoded WebP): transparent 50.5 %, partial 29.8 %, opaque 19.8 %. First/last row and column alpha = 0, outer 4 px strips mean alpha ≤ 0.0021. RGB under α=0 cloud white (249.7). Partial-alpha mean (B−R) = 39.1.

### Set 3 — `water_caustics_1024.webp` + `water_normal_1024.webp` (1024×1024 each)
- Raw: 1536×1536 top-down pure-black sun-caustic web, regenerated for a finer, silkier filament look (thin flowing silver-icy-blue lines, star-bloom highlights at crossing nodes).
- 48 px border crop → LANCZOS to 1024 → two-pass half-offset stitching (`make_seamless`): fuse with `roll(A, 512)` along dynamic-programming minimum-error seam paths (dark caustic-free route, endpoints pinned) in zones x/y (24–232) and (536–744), 16 px anti-aliased feather. Result is toroidal in both axes (border pixels are pure shifted content, so wrap edges connect structurally; transitions switch only in dark zones).
- Caustics stats (decoded): mean luma 0.157, p50 0.078, p90 0.387, p99 0.983, max 1.000; corner 64 px blocks all carry live light threads (max ≥ 0.996).
- Seam metric = wrap edge discontinuity / interior neighbour mean discontinuity (≤ 1 means the wrap edge is as smooth as the interior):
  - caustics vertical wrap 0.02203 / 0.03646 = **0.60**; horizontal wrap 0.03305 / 0.02815 = **1.17**
  - normal vertical wrap 0.00487 / 0.00762 = **0.64**; horizontal wrap 0.00657 / 0.00587 = **1.12**
- Normal map: multi-scale periodic-FFT Gaussian height from the seamless luma (σ 2.2 / 5.5 / 12.0, weights 0.5 / 0.3 / 0.2), `np.roll` central differences, p99 slope = 0.62, OpenGL (+Y up) tangent space. Decoded vector length mean 1.0003, min 0.9940, max 1.0059; Z min 0.765; XY balanced (mean 0.000); max |x| 0.57, |y| 0.64 (real relief). Stored lossless so YUV 4:2:0 chroma subsampling cannot distort the vectors.

### Set 4 — `default_cover.webp` (768×768, 231,200 B)
- Raw: 1536×1536 1:1 anime illustration — crystal-blue water vortex with a champagne-gold + crystal-blue opera water-drop music-note emblem, spray, sparkles, light rays; no text.
- Centered crop of 7 % per side (margin 108 px → 1320×1320, clears any corner badge zone) → LANCZOS to 768×768, WebP q93.
- Decoded corners (64 px): mean luma 0.356 / 0.674 / 0.725 / 0.705, none is a solid badge plate; full-frame visual check shows no text and no watermark.

## 3. Self-check summary

`python assets/hq/verify_hq_assets.py` → ALL CHECKS PASSED (exit 0):

1. All 4 raws exist with expected sizes; all 5 finals exist in `assets/hq/` and `public/assets/`; `assets/default_cover.webp` matches; every synced copy is sha256-identical to its hq master.
2. Dimensions & modes: hero 1600×900 RGBA, cirrus 1600×600 RGBA, caustics 1024×1024 RGB, normal 1024×1024 RGB, cover 768×768 RGB.
3. Cloud RGBA alpha valid (transparent / partial / opaque fractions, eased borders ending at 0, white RGB under α=0, despilled partial-alpha rim).
4. Caustics: dark-field with bright threads, vertical / horizontal wrap ratios 0.60 / 1.17 (≤ 1.25 = seamless), 2×2 tiled preview & 1:1 wrap-seam windows visually verified — no grid ghosting, no visible boundary.
5. Normal map: unit length 0.9940–1.0059, Z > 0, XY balanced, real relief, wrap ratios 0.64 / 1.12, lit/emboss preview verified.
6. Cover: 768×768, corners are painting texture (no badge plate).

Visual inspection (decoded finals, not just in-memory previews):
- `clouds_hero.webp` composited over app-like sky gradient: crisp towering sunlit cumulus, pale-blue volume shadows intact, clean rim, no gray fringe; over white only a very faint soft contour line remains on the top lobes (invisible over blue sky).
- `clouds_cirrus.webp` over sky gradient: silky feathery streaks with star-like wisps, soft fading edges; over white no dark gray fringe.
- `water_caustics_1024.webp`: fine silk-flow filaments with star-bloom crossings, even distribution, 2×2 tiling seamless; `water_normal_1024.webp`: smooth flowing ripple normal map, lit preview shows embossed water ridges.
- `default_cover.webp`: rich, crisp, no text, no watermark.
- All four raw PNG corner strips inspected at 1:1: no watermark or text in any corner.

Notes / limitations:
- `clouds_hero.webp` bottom edge is intentionally opaque (cloud anchored to bottom of viewport); only top/left/right are transparent-faded.
- Cloud layers are lossy WebP (RGBA) for web payload; transparent-pixel RGB is stored as cloud white to avoid dark fringes in any alpha-unaware renderer.
- Raw files kept in `assets/hq/` for provenance: `clouds_hero_raw.png`, `clouds_cirrus_raw.png`, `water_caustics_hq_raw.png`, `furina_cover_clean_raw.png`.

## 4. Reproduce

```
python assets\hq\process_hq_assets.py all
python assets\hq\verify_hq_assets.py
```