# -*- coding: utf-8 -*-
"""
FurinaNCM 200% HQ visual asset pipeline.
Generates final WebP assets under assets/hq/ and syncs copies into public/assets/.

Raws (in assets/hq/):
  clouds_hero_raw.png         2048x1152  -> clouds_hero.webp            1600x900 RGBA
  clouds_cirrus_raw.png       2048x1152  -> clouds_cirrus.webp          1600x600 RGBA
  water_caustics_hq_raw.png   1536x1536  -> water_caustics_1024.webp    1024x1024 seamless RGB
                                           water_normal_1024.webp       1024x1024 seamless RGB normal map
  furina_cover_clean_raw.png  1536x1536  -> default_cover.webp          768x768 RGB
"""
import os
import sys
import shutil
import numpy as np
from PIL import Image, ImageDraw

ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
HQ = os.path.join(ROOT, "assets", "hq")
ASSETS = os.path.join(ROOT, "assets")
PUBLIC = os.path.join(ROOT, "public", "assets")
INSPECT = os.path.join(HQ, "_inspect")
os.makedirs(INSPECT, exist_ok=True)
os.makedirs(PUBLIC, exist_ok=True)


# ----------------------------------------------------------------------------
# helpers
# ----------------------------------------------------------------------------
def smoothstep(e0, e1, x):
    t = np.clip((x - e0) / (e1 - e0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def resize_float(arr, size, resample=Image.Resampling.LANCZOS):
    """Resize a 2D float32 array with PIL (arr in arbitrary range)."""
    im = Image.fromarray(arr.astype(np.float32), mode="F")
    return np.asarray(im.resize(size, resample), dtype=np.float32)


def gauss_blur_reflect(arr, sigma):
    """Gaussian blur with reflect padding via FFT."""
    if sigma <= 0:
        return arr.copy()
    pad = int(np.ceil(sigma * 3.2))
    if arr.ndim == 2:
        p = np.pad(arr, pad, mode="reflect")
        h, w = p.shape
        fy = np.fft.fftfreq(h)[:, None]
        fx = np.fft.rfftfreq(w)[None, :]
        G = np.exp(-2.0 * (np.pi * sigma) ** 2 * (fx * fx + fy * fy))
        out = np.fft.irfft2(np.fft.rfft2(p) * G, s=p.shape).astype(np.float32)
        return out[pad:-pad, pad:-pad]
    else:
        return np.stack([gauss_blur_reflect(arr[..., c], sigma) for c in range(arr.shape[-1])], axis=-1)


def gauss_blur_wrap(arr, sigma):
    """Periodic Gaussian blur via FFT (for seamless textures)."""
    h, w = arr.shape
    fy = np.fft.fftfreq(h)[:, None]
    fx = np.fft.rfftfreq(w)[None, :]
    G = np.exp(-2.0 * (np.pi * sigma) ** 2 * (fx * fx + fy * fy))
    return np.fft.irfft2(np.fft.rfft2(arr) * G, s=arr.shape).astype(np.float32)


def comp_over(rgba, bg):
    """Composite float RGBA (0..1) over bg (0..1 RGB) -> RGB."""
    return rgba[..., :3] * rgba[..., 3:4] + bg * (1.0 - rgba[..., 3:4])


def sky_gradient(w, h, top=(64, 142, 224), bottom=(160, 212, 248)):
    t = np.linspace(0, 1, h, dtype=np.float32)[:, None, None]
    top = np.array(top, np.float32) / 255.0
    bot = np.array(bottom, np.float32) / 255.0
    g = top[None, None, :] * (1 - t) + bot[None, None, :] * t
    return np.broadcast_to(g, (h, w, 3)).astype(np.float32)


def save_rgb_preview(arr01, path, max_w=1200):
    a = np.clip(arr01 * 255.0 + 0.5, 0, 255).astype(np.uint8)
    im = Image.fromarray(a, "RGB")
    if im.width > max_w:
        im = im.resize((max_w, int(round(im.height * max_w / im.width))), Image.Resampling.LANCZOS)
    im.save(path)


# ----------------------------------------------------------------------------
# Cloud matting
# ----------------------------------------------------------------------------
def estimate_sky_field(a):
    """Estimate smooth pure-sky background color field (HxWx3 float) from an image
    where clouds sit on a blue sky gradient."""
    h, w, _ = a.shape
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    seed = (r < 125) & ((b - r) > 90) & (b > 165) & (g > 70)
    ys, xs = np.where(seed)
    rng = np.random.default_rng(7)
    n = min(150000, len(ys))
    idx = rng.choice(len(ys), size=n, replace=False)
    yy = (ys[idx] / h).astype(np.float64)
    xx = (xs[idx] / w).astype(np.float64)
    deg = 3
    terms = []
    for d in range(deg + 1):
        for i in range(d + 1):
            terms.append((xx ** (d - i)) * (yy ** i))
    A = np.stack(terms, 1)
    coefs = []
    keep = np.ones(n, bool)
    for it in range(4):
        res = None
        for c in range(3):
            vals = a[ys[idx], xs[idx], c].astype(np.float64)
            cfs, *_ = np.linalg.lstsq(A[keep], vals[keep], rcond=None)
            coefs.append(cfs)
            res = vals - A @ cfs
        lim = (2.5 if it == 0 else 2.0) * res[keep].std()
        keep = np.abs(res) < lim
    YY, XX = np.mgrid[0:h, 0:w]
    xxf = (XX / w).astype(np.float32)
    yyf = (YY / h).astype(np.float32)
    B = np.zeros((h, w, 3), np.float32)
    for c in range(3):
        f = np.zeros((h, w), np.float32)
        k = 0
        for d in range(deg + 1):
            for i in range(d + 1):
                f += float(coefs[c][k]) * (xxf ** (d - i)) * (yyf ** i)
                k += 1
        B[..., c] = f

    # Local adaptive correction with normalized convolution on pure-sky pixels.
    for it in range(3):
        res = a - B
        d = np.sqrt((res ** 2).mean(axis=2))
        gate = (r < 150) & ((b - r) > 60) & (b > 150)
        wgt = (np.exp(-(d / 7.0) ** 2) * gate).astype(np.float32)
        den = gauss_blur_reflect(wgt, 26.0)
        num = gauss_blur_reflect(a * wgt[..., None], 26.0)
        local = num / np.maximum(den[..., None], 1e-5)
        conf = smoothstep(0.015, 0.30, den)[..., None]
        B = B + (local - B) * conf
    return B


def matte_clouds(a, t0, t1, fg_r=250.0, alpha_pre_smooth=0.6, name="", whitening=0.0, whiten_pow=1.3):
    """Key out blue sky -> (F float RGB 0..255, alpha float 0..1).

    whitening > 0 applies an edge despill / soft rim-light: partial-alpha
    foreground colour is pulled toward sunlit cloud white with weight
        w = whitening * (1 - alpha) ** whiten_pow
    This removes the thin blue outline that otherwise shows where the
    estimated alpha overshoots on anti-aliased cloud rims (visible over
    pale backgrounds) and leaves a luminous sunlit rim over blue sky.
    """
    rgb = a.astype(np.float32)
    B = estimate_sky_field(rgb)
    BR = B[..., 0]
    araw = (rgb[..., 0] - BR) / np.maximum(fg_r - BR, 1.0)
    araw = np.clip(araw, 0.0, 1.0)
    if alpha_pre_smooth > 0:
        araw = gauss_blur_reflect(araw, alpha_pre_smooth)
    alpha = smoothstep(t0, t1, araw)

    # diagnostics: sky fit residual on clearly-sky pixels
    sky_px = (araw < 0.03)
    resid = (rgb[..., 0] - B[..., 0])[sky_px]
    print(f"[{name}] sky-like frac={sky_px.mean():.3f}  R resid std={resid.std():.2f} p99abs={np.percentile(np.abs(resid), 99):.2f}")
    print(f"[{name}] alpha: zero={np.mean(alpha < 1e-4):.3f} partial={np.mean((alpha > 1e-4) & (alpha < 0.999)):.3f} opaque={np.mean(alpha >= 0.999):.3f}")

    # unmix foreground colour: C = alpha*F + (1-alpha)*B
    fallback = np.array([246, 250, 255], np.float32)  # cool cloud white
    eps = 1e-3
    F = (rgb - (1.0 - alpha[..., None]) * B) / np.maximum(alpha[..., None], eps)
    F = np.clip(F, 0.0, 255.0)
    if whitening > 0:
        rim_white = np.array([250, 252, 255], np.float32)
        ww = (whitening * ((1.0 - alpha) ** whiten_pow))[..., None]
        F = F + ww * (rim_white - F)
    wb = smoothstep(0.0, 0.12, alpha)[..., None]
    F = wb * F + (1.0 - wb) * fallback
    return F.astype(np.float32), alpha.astype(np.float32), B, araw


def resize_rgba_premult(F, alpha, size):
    """Premultiplied-alpha LANCZOS resize of float RGB(0..255)+alpha(0..1)."""
    tw, th = size
    prem = F * alpha[..., None]
    out = np.zeros((th, tw, 4), np.float32)
    for c in range(3):
        out[..., c] = resize_float(prem[..., c], (tw, th))
    out[..., 3] = np.clip(resize_float(alpha, (tw, th)), 0.0, 1.0)
    A2 = out[..., 3]
    rgb = out[..., :3] / np.maximum(A2[..., None], 1e-4)
    rgb = np.clip(rgb, 0.0, 255.0)
    # low-alpha colour stabilisation -> cloud white (no dark fringe)
    fallback = np.array([246, 250, 255], np.float32)
    w = smoothstep(0.0, 0.10, A2)[..., None]
    rgb = w * rgb + (1.0 - w) * fallback
    A2 = np.where(A2 < 0.5 / 255.0, 0.0, A2)
    rgba8 = np.zeros((th, tw, 4), np.uint8)
    rgba8[..., :3] = np.clip(rgb + 0.5, 0, 255).astype(np.uint8)
    rgba8[..., 3] = np.clip(A2 * 255.0 + 0.5, 0, 255).astype(np.uint8)
    return rgba8


def save_rgba_webp(rgba8, path, quality=93):
    Image.fromarray(rgba8, "RGBA").save(path, "WEBP", quality=quality, method=6, alpha_quality=100)
    print(f"SAVED {path}  {os.path.getsize(path)} bytes  {rgba8.shape[1]}x{rgba8.shape[0]}")


def border_profile(alpha, thr=0.02):
    h, w = alpha.shape
    def frac(v):
        return float((v > thr).mean())
    return dict(top=frac(alpha[0, :]), bottom=frac(alpha[-1, :]), left=frac(alpha[:, 0]), right=frac(alpha[:, -1]),
                left_40=frac(alpha[:, :40].max(1)), right_40=frac(alpha[:, -40:].max(1)))


def make_cloud_previews(rgba8, name, zoom_boxes=None):
    h, w, _ = rgba8.shape
    rgba = rgba8.astype(np.float32) / 255.0
    # 1) composite over app-like sky gradient
    bg = sky_gradient(w, h)
    comp = comp_over(rgba, bg)
    save_rgb_preview(comp, os.path.join(INSPECT, f"{name}_preview_sky.png"), max_w=1200)
    # 2) composite over dark navy to spot light fringes
    bg2 = np.zeros((h, w, 3), np.float32) + np.array([10, 28, 60], np.float32) / 255.0
    save_rgb_preview(comp_over(rgba, bg2), os.path.join(INSPECT, f"{name}_preview_dark.png"), max_w=1200)
    # 3) alpha visualisation on checker
    yy, xx = np.mgrid[0:h, 0:w]
    chk = (((xx // 24) + (yy // 24)) % 2).astype(np.float32) * 0.25 + 0.55
    chk = np.repeat(chk[..., None], 3, axis=2)
    save_rgb_preview(comp_over(rgba, chk), os.path.join(INSPECT, f"{name}_preview_checker.png"), max_w=1200)
    save_rgb_preview(np.repeat(rgba[..., 3:4], 3, axis=2), os.path.join(INSPECT, f"{name}_alpha.png"), max_w=1200)
    # 4) 1:1 edge zooms on magenta + sky side by side
    if zoom_boxes:
        tiles = []
        for (x0, y0, s) in zoom_boxes:
            tile_rgba = rgba[y0:y0 + s, x0:x0 + s]
            mag = np.zeros((s, s, 3), np.float32) + np.array([255, 0, 255], np.float32) / 255.0
            sky = sky_gradient(s, s, (70, 150, 228), (70, 150, 228))
            t1 = comp_over(tile_rgba, sky)
            t2 = comp_over(tile_rgba, mag)
            t3 = np.repeat(tile_rgba[..., 3:4], 3, axis=2)
            tiles.append(np.concatenate([t1, t2, t3], axis=1))
        sheet = np.concatenate(tiles, axis=0)
        save_rgb_preview(sheet, os.path.join(INSPECT, f"{name}_edge_zooms.png"), max_w=2400)


def process_hero():
    print("\n=== clouds_hero ===")
    raw = Image.open(os.path.join(HQ, "clouds_hero_raw.png")).convert("RGB")
    a = np.asarray(raw, dtype=np.float32)
    F, alpha, B, araw = matte_clouds(a, t0=0.045, t1=0.40, name="hero", whitening=1.0, whiten_pow=1.2)
    print("[hero] border touch (raw 2048x1152):", border_profile(alpha))

    # subtle horizontal edge easing so the layer never shows a hard cut when drifting
    h, w = alpha.shape
    x = np.arange(w, dtype=np.float32)
    ew = 29.0  # ~1.4% of width
    edge_x = smoothstep(0.0, ew, x) * (1.0 - smoothstep(w - 1 - ew, w - 1, x))
    alpha = alpha * edge_x[None, :]

    final = resize_rgba_premult(F, alpha, (1600, 900))
    out_path = os.path.join(HQ, "clouds_hero.webp")
    save_rgba_webp(final, out_path, quality=93)
    shutil.copyfile(out_path, os.path.join(PUBLIC, "clouds_hero.webp"))

    make_cloud_previews(final, "clouds_hero", zoom_boxes=[(360, 150, 300), (1120, 420, 300), (60, 570, 300)])
    # save rgba8 png for inspection? not needed.
    return final


def process_cirrus():
    print("\n=== clouds_cirrus ===")
    raw = Image.open(os.path.join(HQ, "clouds_cirrus_raw.png")).convert("RGB")
    a = np.asarray(raw, dtype=np.float32)
    F, alpha, B, araw = matte_clouds(a, t0=0.05, t1=0.52, name="cirrus", whitening=0.9, whiten_pow=1.3)
    print("[cirrus] border touch (raw 2048x1152):", border_profile(alpha))

    # Full 16:9 matte preview
    rgba_full = np.zeros((1152, 2048, 4), np.uint8)
    rgba_full[..., :3] = np.clip(F + 0.5, 0, 255).astype(np.uint8)
    rgba_full[..., 3] = np.clip(alpha * 255.0 + 0.5, 0, 255).astype(np.uint8)
    # candidate bands for 8:3 (2048x768)
    band_h = 768
    rows = []
    for y0 in (96, 160, 192, 224, 288):
        band = rgba_full[y0:y0 + band_h]
        small = np.asarray(Image.fromarray(band, "RGBA").resize((800, 300), Image.Resampling.LANCZOS), np.float32) / 255.0
        bg = sky_gradient(800, 300)
        comp = comp_over(small, bg)
        rows.append(comp)
    sheet = np.concatenate(rows, axis=0)
    save_rgb_preview(sheet, os.path.join(INSPECT, "cirrus_crop_candidates.png"), max_w=800)

    # chosen band (after visual comparison of candidates): y0=168
    y0 = 168
    Fb = F[y0:y0 + band_h]
    ab = alpha[y0:y0 + band_h]
    # gentle edge easing so parallax drift never exposes a hard cut
    xb = np.arange(2048, dtype=np.float32)
    yb = np.arange(band_h, dtype=np.float32)
    ex = smoothstep(0.0, 56.0, xb) * (1.0 - smoothstep(2047.0 - 56.0, 2047.0, xb))
    ey = smoothstep(0.0, 26.0, yb) * (1.0 - smoothstep(band_h - 1.0 - 34.0, band_h - 1.0, yb))
    ab = ab * ey[:, None] * ex[None, :]
    final = resize_rgba_premult(Fb, ab, (1600, 600))
    out_path = os.path.join(HQ, "clouds_cirrus.webp")
    save_rgba_webp(final, out_path, quality=93)
    shutil.copyfile(out_path, os.path.join(PUBLIC, "clouds_cirrus.webp"))
    make_cloud_previews(final, "clouds_cirrus", zoom_boxes=[(120, 130, 300), (1120, 150, 300), (620, 280, 300)])
    return final


# ----------------------------------------------------------------------------
# Caustics seamless + normal map
# ----------------------------------------------------------------------------
def periodic_resize(T, S_out, pad=40):
    """Resize a periodic SxS tile to S_out x S_out while preserving exact periodicity.
    The padded wrap image is scaled by exactly S_out/S and its centre S_out window is cropped."""
    S = T.shape[0]
    Tp = np.pad(T, pad, mode="wrap")
    n_in = Tp.shape[0]
    target = int(round(n_in * S_out / S))
    scale = target / n_in
    big = resize_float(Tp, (target, target))
    off = int(round(pad * scale))
    assert off + S_out <= target, (off, S_out, target)
    return big[off:off + S_out, off:off + S_out]


def seam_stats(img, label=""):
    """Compare wrap-edge difference against interior adjacent-line difference."""
    if img.ndim == 3:
        img = img.mean(axis=2) if img.shape[2] == 3 else img[..., 0]
    d = np.abs(np.diff(img, axis=0)).mean(axis=1)  # along y, per row gap
    dx = np.abs(np.diff(img, axis=1)).mean(axis=0)
    wrap_y = np.abs(img[0, :] - img[-1, :]).mean()
    wrap_x = np.abs(img[:, 0] - img[:, -1]).mean()
    print(f"[seam {label}] wrapY={wrap_y:.4f} interiorY mean={d.mean():.4f} p95={np.percentile(d,95):.4f} ratio={wrap_y/max(d.mean(),1e-6):.2f} | "
          f"wrapX={wrap_x:.4f} interiorX mean={dx.mean():.4f} p95={np.percentile(dx,95):.4f} ratio={wrap_x/max(dx.mean(),1e-6):.2f}")
    return wrap_x, wrap_y, float(dx.mean()), float(d.mean())


def dp_path(cost, margin=0, pin=True):
    """Minimum-cost seam path (dynamic programming) through a cost image (T x W).
    Returns chosen column per row. Endpoints are pinned to the zone centre so that the
    resulting weight field stays periodic across the perpendicular wrap edge."""
    Tn, W = cost.shape
    c = cost.astype(np.float64).copy()
    if margin > 0:
        c[:, :margin] += 10.0
        c[:, W - margin:] += 10.0
    if pin:
        center = (W - 1) / 2.0
        pen = 50.0 * np.abs(np.arange(W) - center)
        c[0] += pen
        c[-1] += pen
    dp = np.empty_like(c)
    bt = np.zeros((Tn, W), np.int8)
    dp[0] = c[0]
    cols = np.arange(W)
    for t in range(1, Tn):
        prev = dp[t - 1]
        left = np.empty(W); left[0] = np.inf; left[1:] = prev[:-1]
        right = np.empty(W); right[-1] = np.inf; right[:-1] = prev[1:]
        stack = np.stack([left, prev, right], 0)
        idx = np.argmin(stack, 0)
        dp[t] = c[t] + stack[idx, cols]
        bt[t] = idx - 1
    path = np.empty(Tn, np.int64)
    x = int(np.argmin(dp[-1]))
    path[-1] = x
    for t in range(Tn - 1, 0, -1):
        x = x + int(bt[t, x])
        path[t - 1] = x
    return path


def seam_weights(path, zone_w, feather, invert=False):
    idx = np.arange(zone_w, dtype=np.float32)[None, :]
    c = path.astype(np.float32)[:, None]
    w = smoothstep(c - feather / 2.0, c + feather / 2.0, idx)
    if invert:
        w = 1.0 - w
    return w.astype(np.float32)


def make_seamless(T, z1=(24, 232), z2=(536, 744), feather=3.0):
    """Seamless toroidal tiling via two-pass half-offset stitching (X then Y).
    Each pass fuses the image with its S/2-offset copy along minimum-error seam paths
    (dark caustic-free route, DP) with a narrow anti-aliased feather. Because the tile
    borders are pure shifted content, wrap edges connect structurally (lines continue
    across the seam); internal transitions only switch in dark zones -> no ghost bands."""
    S = T.shape[0]
    half = S // 2
    mg = int(feather // 2) + 2

    # ---- X pass: A -> roll_x(A, S/2) ----
    Bx = np.roll(T, half, axis=1)
    costx = np.abs(T - Bx)
    x0a, x1a = z1
    x0b, x1b = z2
    pa = dp_path(costx[:, x0a:x1a], margin=mg)   # Bx -> A (invert=False gives 0 then 1)
    pb = dp_path(costx[:, x0b:x1b], margin=mg)   # A -> Bx
    Wx = np.zeros((S, S), np.float32)
    Wx[:, x0a:x1a] = seam_weights(pa, x1a - x0a, feather, invert=False)
    Wx[:, x1a:x0b] = 1.0
    Wx[:, x0b:x1b] = seam_weights(pb, x1b - x0b, feather, invert=True)
    T1 = Wx * T + (1.0 - Wx) * Bx

    # ---- Y pass: T1 -> roll_y(T1, S/2) ----
    By = np.roll(T1, half, axis=0)
    costy = np.abs(T1 - By).T  # time = x (columns), state = y
    y0a, y1a = z1
    y0b, y1b = z2
    qa = dp_path(costy[:, y0a:y1a], margin=mg)   # By -> T1
    qb = dp_path(costy[:, y0b:y1b], margin=mg)   # T1 -> By
    Wy = np.zeros((S, S), np.float32)
    Wy[y0a:y1a, :] = seam_weights(qa, y1a - y0a, feather, invert=False).T
    Wy[y1a:y0b, :] = 1.0
    Wy[y0b:y1b, :] = seam_weights(qb, y1b - y0b, feather, invert=True).T
    T2 = Wy * T1 + (1.0 - Wy) * By
    return np.clip(T2, 0.0, 1.0).astype(np.float32)


def make_normal_map(L, sigmas=(2.2, 5.5, 12.0), weights=(0.5, 0.3, 0.2), p99_slope=0.62):
    """Multi-scale water-wave height -> tangent-space normal map (OpenGL, +Y up).
    Periodic FFT Gaussian blurs + np.roll central differences keep the map exactly tileable."""
    H = np.zeros_like(L, dtype=np.float32)
    for w, s in zip(weights, sigmas):
        H += w * gauss_blur_wrap(L.astype(np.float32), s)
    H = (H - H.min()) / max(float(H.max() - H.min()), 1e-8)
    gx = 0.5 * (np.roll(H, -1, axis=1) - np.roll(H, 1, axis=1))
    gy = 0.5 * (np.roll(H, -1, axis=0) - np.roll(H, 1, axis=0))
    mag = np.sqrt(gx * gx + gy * gy)
    scale = p99_slope / max(float(np.percentile(mag, 99.0)), 1e-8)
    gx *= scale
    gy *= scale
    nx = -gx
    ny = gy  # image y is down; OpenGL tangent space +Y is up
    inv = 1.0 / np.sqrt(nx * nx + ny * ny + 1.0)
    nx *= inv; ny *= inv; nz = inv
    rgb = np.stack([nx * 0.5 + 0.5, ny * 0.5 + 0.5, nz * 0.5 + 0.5], axis=-1)
    return np.clip(rgb, 0.0, 1.0).astype(np.float32), H


def process_caustics():
    print("\n=== water_caustics ===")
    raw = Image.open(os.path.join(HQ, "water_caustics_hq_raw.png")).convert("RGB")
    rgb_raw = np.asarray(raw, dtype=np.float32) / 255.0
    g = np.asarray(raw.convert("L"), dtype=np.float32) / 255.0
    print("[caustics] raw %s stats min=%.3f mean=%.4f p50=%.3f p90=%.3f p99=%.3f max=%.3f | chroma spread=%.4f" % (
        (raw.size,), g.min(), g.mean(), np.percentile(g, 50), np.percentile(g, 90), np.percentile(g, 99), g.max(),
        float((rgb_raw.max(2) - rgb_raw.min(2)).mean())))

    # 1) crop margins to stay clear of corners / any watermark zone, resize to 1024
    margin = 48
    c = g[margin:-margin, margin:-margin]
    tile0 = np.clip(resize_float(c, (1024, 1024)), 0.0, 1.0).astype(np.float32)
    seam_stats(tile0, "caustics-resized-raw (not yet seamless)")

    # 2) two-pass half-offset minimum-error seam stitching -> 1024x1024 seamless tile
    tile = make_seamless(tile0, z1=(24, 232), z2=(536, 744), feather=16.0)
    seam_stats(tile, "caustics-seamless-float")
    print("[caustics] tile stats min=%.3f mean=%.4f p50=%.3f p90=%.3f p99=%.3f max=%.3f  zero-frac=%.3f" % (
        tile.min(), tile.mean(), np.percentile(tile, 50), np.percentile(tile, 90), np.percentile(tile, 99), tile.max(), float((tile < 1e-4).mean())))

    # 3) save caustics WebP (RGB, neutral grayscale)
    u8 = np.clip(tile * 255.0 + 0.5, 0, 255).astype(np.uint8)
    caustics_im = Image.fromarray(np.stack([u8, u8, u8], axis=-1), "RGB")
    out_c = os.path.join(HQ, "water_caustics_1024.webp")
    caustics_im.save(out_c, "WEBP", quality=94, method=6)
    print(f"SAVED {out_c}  {os.path.getsize(out_c)} bytes  1024x1024")
    shutil.copyfile(out_c, os.path.join(PUBLIC, "water_caustics_1024.webp"))
    # post-decode seam check
    dec = np.asarray(Image.open(out_c).convert("L"), dtype=np.float32) / 255.0
    seam_stats(dec, "water_caustics_1024.webp (decoded)")

    # 4) multi-scale normal map
    normal, H = make_normal_map(tile)
    n8 = np.clip(normal * 255.0 + 0.5, 0, 255).astype(np.uint8)
    out_n = os.path.join(HQ, "water_normal_1024.webp")
    # lossless WebP: avoids YUV 4:2:0 chroma subsampling so tangent-space vectors stay unit length
    Image.fromarray(n8, "RGB").save(out_n, "WEBP", lossless=True, quality=100, method=6)
    print(f"SAVED {out_n}  {os.path.getsize(out_n)} bytes  1024x1024")
    shutil.copyfile(out_n, os.path.join(PUBLIC, "water_normal_1024.webp"))
    ndec = np.asarray(Image.open(out_n).convert("RGB"), dtype=np.float32) / 255.0
    seam_stats(ndec, "water_normal_1024.webp (decoded RGB)")
    nv = ndec * 2.0 - 1.0
    nlen = np.sqrt((nv ** 2).sum(-1))
    print("[normal] vector length mean=%.4f min=%.4f max=%.4f | R range [%d,%d] G range [%d,%d] B range [%d,%d]" % (
        float(nlen.mean()), float(nlen.min()), float(nlen.max()),
        n8[..., 0].min(), n8[..., 0].max(), n8[..., 1].min(), n8[..., 1].max(), n8[..., 2].min(), n8[..., 2].max()))

    # 5) inspection previews (work files only)
    tiled = np.tile(tile, (2, 2))
    save_rgb_preview(np.repeat(tiled[..., None], 3, axis=2), os.path.join(INSPECT, "final_caustics_tiled_2x2.png"), max_w=1600)
    save_rgb_preview(normal, os.path.join(INSPECT, "final_normal_full.png"), max_w=1024)
    nt = np.tile(normal, (2, 2, 1))
    save_rgb_preview(nt, os.path.join(INSPECT, "final_normal_tiled_2x2.png"), max_w=1200)
    # lit preview of normal map (emboss check)
    lx, ly, lz = -0.45, 0.45, 0.77
    ln = (lx * lx + ly * ly + lz * lz) ** 0.5
    lx, ly, lz = lx / ln, ly / ln, lz / ln
    lam = np.clip(normal[..., 0] * 2 - 1, -1, 1) * lx + np.clip(normal[..., 1] * 2 - 1, -1, 1) * ly + normal[..., 2] * 2 - 1
    # note: light specified in OpenGL (+Y up) space: use ny = G*2-1
    lit = np.clip(0.25 + 0.75 * np.clip(lam, 0, 1), 0, 1)
    save_rgb_preview(np.stack([lit, lit, lit], -1), os.path.join(INSPECT, "final_normal_lit.png"), max_w=1024)
    # center-seam 1:1 windows
    c1 = np.roll(tile, (256, 256), axis=(0, 1))[:512, :512]
    c2 = np.roll(tile, (256, 0), axis=(0, 1))[:512, :512]
    c3 = np.roll(tile, (0, 256), axis=(0, 1))[:512, :512]
    sep = np.full((512, 8), 0.5, np.float32)
    sheet = np.concatenate([c1, sep, c2, sep, c3], axis=1)
    save_rgb_preview(np.repeat(sheet[..., None], 3, axis=2), os.path.join(INSPECT, "final_caustics_seam_windows.png"), max_w=1600)
    return tile, normal


# ----------------------------------------------------------------------------
# Cover
# ----------------------------------------------------------------------------
def process_cover():
    print("\n=== default_cover ===")
    raw = Image.open(os.path.join(HQ, "furina_cover_clean_raw.png")).convert("RGB")
    w, h = raw.size
    m = int(round(w * 0.07))  # 7% per side -> removes any corner watermark zone
    crop = raw.crop((m, m, w - m, h - m))
    final = crop.resize((768, 768), Image.Resampling.LANCZOS)
    out = os.path.join(HQ, "default_cover.webp")
    final.save(out, "WEBP", quality=93, method=6)
    print(f"SAVED {out}  {os.path.getsize(out)} bytes  crop_margin={m}px source_crop={crop.size}")
    shutil.copyfile(out, os.path.join(ASSETS, "default_cover.webp"))
    shutil.copyfile(out, os.path.join(PUBLIC, "default_cover.webp"))
    final.save(os.path.join(INSPECT, "default_cover_preview.png"))
    return final


if __name__ == "__main__":
    stage = sys.argv[1] if len(sys.argv) > 1 else "all"
    if stage in ("clouds", "all"):
        process_hero()
        process_cirrus()
    if stage in ("caustics", "all"):
        process_caustics()
    if stage in ("cover", "all"):
        process_cover()
