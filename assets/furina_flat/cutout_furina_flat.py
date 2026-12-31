#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""Furina flat-theme asset pipeline: chroma-key matting -> RGBA WebP.

Input : assets/furina_flat/raw/<name>_raw.png   (flat anime art on pink/magenta key backdrop)
Output: assets/furina_flat/<name>.webp  +  public/assets/furina_flat/<name>.webp (same bytes)
        __diag__/ previews (composited over light/dark theme colours + alpha maps)

Method (numpy + Pillow only):
  1. magenta-ness score  s = min(R, B) - G   (key backdrop high, character low - bimodal)
  2. backdrop level found per image from the histogram mode of s; a smooth 2nd-order polynomial
     field B(x, y) per channel is fitted to the backdrop pixels (handles vignette)
  3. soft alpha = clip((bg - noise - s) / (bg - noise - s_fg), 0, 1)  (s_fg = 22 keeps every
     character colour, incl. blush / mouth / pink cake cream, fully opaque)
  4. colour un-mixing  F = (C - (1 - a) B) / a  removes pink spill from anti-aliased edges
  5. edge despill: partial-alpha pixels get excess magenta removed (raise G toward min(R, B))
  6. transparent-area colour bleed (iterative box-blur pull from opaque colours) so hidden RGB
     is never pink; then connected-component cleanup (drops specks), hole detection
  7. tight bbox crop -> premultiplied-alpha LANCZOS resize -> target canvas placement
     (hero: bottom-aligned; peek: bottom-aligned; chibi/salon: centred with margin)
  8. save lossy RGBA WebP (quality 95, method 6, alpha_quality 100) and mirror to public/
"""
import os
import sys
import shutil
import numpy as np
from PIL import Image, ImageFilter

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
RAW = os.path.join(HERE, "raw")
PUB = os.path.join(ROOT, "public", "assets", "furina_flat")
DIAG = os.path.join(HERE, "__diag__")

# name -> (raw file, (w, h), mode, dict of extras)
ASSETS = {
    "hero_day":        dict(raw="hero_day_raw.png",        size=(720, 560), mode="hero"),
    "hero_night":      dict(raw="hero_night_raw.png",      size=(720, 560), mode="hero"),
    "chibi_play":      dict(raw="chibi_play_raw.png",      size=(512, 512), mode="center", margin=12),
    "chibi_pause":     dict(raw="chibi_pause_raw.png",     size=(512, 512), mode="center", margin=12),
    "chibi_poke":      dict(raw="chibi_poke_raw.png",      size=(512, 512), mode="center", margin=12),
    "chibi_peek":      dict(raw="chibi_peek_raw.png",      size=(512, 320), mode="peek",   margin_x=8, margin_top=6),
    "chibi_empty":     dict(raw="chibi_empty_raw.png",     size=(512, 512), mode="center", margin=12),
    "salon_usher":     dict(raw="salon_usher_raw.png",     size=(256, 256), mode="center", margin=10),
    "salon_chevalmarin": dict(raw="salon_chevalmarin_raw.png", size=(256, 256), mode="center", margin=10),
    "salon_crabaletta": dict(raw="salon_crabaletta_raw.png", size=(256, 256), mode="center", margin=10),
    "salon_singer":    dict(raw="salon_singer_raw.png",    size=(256, 256), mode="center", margin=10),
}


def smoothstep(e0, e1, x):
    t = np.clip((x - e0) / (e1 - e0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def box_blur(arr, radius):
    """Fast box blur using cumulative sums (edge-replicated). arr: HxW or HxWxC float."""
    if arr.ndim == 2:
        arr = arr[..., None]
        squeeze = True
    else:
        squeeze = False
    k = 2 * radius + 1
    p = np.pad(arr, ((radius, radius), (0, 0), (0, 0)), mode="edge")
    cs = np.cumsum(p, axis=0, dtype=np.float64)
    cs = np.concatenate([np.zeros((1, arr.shape[1], arr.shape[2])), cs], axis=0)
    v = (cs[k:] - cs[:-k]) / k
    p = np.pad(v, ((0, 0), (radius, radius), (0, 0)), mode="edge")
    cs = np.cumsum(p, axis=1, dtype=np.float64)
    cs = np.concatenate([np.zeros((arr.shape[0], 1, arr.shape[2])), cs], axis=1)
    out = (cs[:, k:] - cs[:, :-k]) / k
    out = out.astype(np.float32)
    return out[..., 0] if squeeze else out


def poly_field_fit(a, mask, deg=2, max_pts=30000):
    """Fit smooth per-channel polynomial (x, y normalized to [-1,1]) on mask pixels."""
    h, w, _ = a.shape
    ys, xs = np.nonzero(mask)
    if len(xs) > max_pts:
        sel = np.random.default_rng(7).choice(len(xs), max_pts, replace=False)
        ys, xs = ys[sel], xs[sel]
    xn = (xs.astype(np.float64) / (w - 1)) * 2 - 1
    yn = (ys.astype(np.float64) / (h - 1)) * 2 - 1
    def feats(x, y):
        cols = [np.ones_like(x), x, y, x * x, x * y, y * y]
        if deg >= 3:
            cols += [x ** 3, x * x * y, x * y * y, y ** 3]
        return np.stack(cols, axis=1)
    A = feats(xn, yn)
    coef, *_ = np.linalg.lstsq(A, a[ys, xs].astype(np.float64), rcond=None)   # (6 or 10, 3)
    # evaluate on a coarse grid then bilinear-upsample (field is smooth)
    gy, gx = np.mgrid[0:h:8, 0:w:8].astype(np.float64)
    gxn = (gx / (w - 1)) * 2 - 1
    gyn = (gy / (h - 1)) * 2 - 1
    G = feats(gxn.ravel(), gyn.ravel()) @ coef
    G = G.reshape(gx.shape[0], gx.shape[1], 3).astype(np.float32)
    field = np.empty((h, w, 3), np.float32)
    for c in range(3):
        grid = Image.fromarray(G[..., c], mode="F").resize((w, h), Image.Resampling.BICUBIC)
        field[..., c] = np.asarray(grid, np.float32)
    field = np.clip(field, 0, 255)
    resid = np.abs(a[ys, xs] - field[ys, xs]).mean()
    return field, float(resid)


def flood_from_border(free_mask):
    """Return boolean mask of pixels reachable from image border through free_mask (4-neigh).

    Fast vectorised variant: alternate horizontal run-filling (label rows with run ids and
    spread 'reached' to the whole run) with vertical 1-step propagation until stable.
    """
    h, w = free_mask.shape
    reach = np.zeros((h, w), bool)
    reach[0, :] = free_mask[0, :]
    reach[-1, :] = free_mask[-1, :]
    reach[:, 0] = free_mask[:, 0]
    reach[:, -1] = free_mask[:, -1]
    row_off = (np.arange(h, dtype=np.int64) * (w + 1))[:, None]
    run_id = np.cumsum(~free_mask, axis=1, dtype=np.int64) + row_off    # unique id per free run
    flat_id = run_id.ravel()
    size = h * (w + 1) + w + 2
    for _ in range(200):
        # horizontal: mark whole free runs that contain any reached pixel
        touched = np.bincount(flat_id[reach.ravel()], minlength=size) > 0
        grow_h = touched[flat_id].reshape(h, w) & free_mask
        new_reach = reach | grow_h
        # vertical one step
        up = np.zeros_like(new_reach); up[1:, :] = new_reach[:-1, :] & free_mask[1:, :]
        dn = np.zeros_like(new_reach); dn[:-1, :] = new_reach[1:, :] & free_mask[:-1, :]
        new_reach |= up | dn
        if np.array_equal(new_reach, reach):
            break
        reach = new_reach
    return reach


def components(mask, collect_limit=None):
    """Label 4-connected components (BFS) on boolean mask.

    Returns list of (area, bbox, pixels) where pixels is a list of (y, x) when
    area <= collect_limit (else None).
    """
    h, w = mask.shape
    visited = np.zeros((h, w), bool)
    ys, xs = np.nonzero(mask)
    comps = []
    for y0, x0 in zip(ys.tolist(), xs.tolist()):
        if visited[y0, x0]:
            continue
        stack = [(y0, x0)]
        visited[y0, x0] = True
        area = 0
        minx = maxx = x0
        miny = maxy = y0
        pix = [] if collect_limit is not None else None
        too_big = False
        while stack:
            y, x = stack.pop()
            area += 1
            if pix is not None:
                if area <= collect_limit:
                    pix.append((y, x))
                else:
                    pix = None
            if x < minx: minx = x
            if x > maxx: maxx = x
            if y < miny: miny = y
            if y > maxy: maxy = y
            if y > 0 and mask[y - 1, x] and not visited[y - 1, x]:
                visited[y - 1, x] = True; stack.append((y - 1, x))
            if y + 1 < h and mask[y + 1, x] and not visited[y + 1, x]:
                visited[y + 1, x] = True; stack.append((y + 1, x))
            if x > 0 and mask[y, x - 1] and not visited[y, x - 1]:
                visited[y, x - 1] = True; stack.append((y, x - 1))
            if x + 1 < w and mask[y, x + 1] and not visited[y, x + 1]:
                visited[y, x + 1] = True; stack.append((y, x + 1))
        comps.append((area, (minx, miny, maxx, maxy), pix))
    return comps


def resize_rgba_premult(F, alpha, size):
    """Premultiplied-alpha LANCZOS resize. F: HxWx3 float 0..255, alpha HxW float 0..1."""
    h, w = alpha.shape
    nw, nh = size
    pm = np.dstack([F * alpha[..., None], alpha[..., None] * 255.0]).astype(np.float32)
    chans = []
    for c in range(4):
        im = Image.fromarray(pm[..., c], mode="F").resize((nw, nh), Image.Resampling.LANCZOS)
        chans.append(np.asarray(im, np.float32))
    a = np.clip(chans[3], 0, 255) / 255.0
    rgb = np.stack(chans[:3], axis=-1)
    out = np.zeros((nh, nw, 3), np.float32)
    nz = a > 1e-4
    out[nz] = rgb[nz] / a[nz][:, None]
    return np.clip(out, 0, 255), a


def process(name, spec, verbose=True):
    raw_path = os.path.join(RAW, spec["raw"])
    im = Image.open(raw_path).convert("RGB")
    a = np.asarray(im, np.float32)
    h, w, _ = a.shape
    s = np.minimum(a[..., 0], a[..., 2]) - a[..., 1]

    # --- backdrop level: histogram mode of s (4-wide bins from 60..255) ---
    hi = np.clip(s, 0, 255)
    hist, edges = np.histogram(hi, bins=np.arange(60, 260, 4))
    bg_s = float(edges[int(np.argmax(hist))] + 2.0)

    # --- backdrop mask + smooth colour field ---
    bg_mask = s > bg_s - 0.13 * bg_s
    # ignore possible character bits: keep only pixels close to the modal pink hue
    bg_field, resid = poly_field_fit(a, bg_mask, deg=2)

    # --- soft alpha ---
    noise = 0.095 * bg_s
    s_fg = 22.0
    alpha = np.clip((bg_s - noise - s) / (bg_s - noise - s_fg), 0.0, 1.0).astype(np.float32)
    alpha[alpha < 0.035] = 0.0

    # --- colour un-mixing ---
    B = bg_field
    eps = 0.04
    a_safe = np.maximum(alpha, eps)[..., None]
    F = (a - (1.0 - alpha[..., None]) * B) / a_safe
    F = np.clip(F, 0.0, 255.0)

    # --- edge despill (remove excess pink/magenta on soft edge pixels) ---
    e = np.minimum(F[..., 0], F[..., 2]) - F[..., 1]
    w_d = np.clip((0.985 - alpha) / 0.55, 0.0, 1.0)
    boost = np.clip(e - 8.0, 0.0, None) * 0.92 * w_d
    F[..., 1] = np.clip(F[..., 1] + boost, 0.0, 255.0)
    # mild secondary pass: cap R/B when they sit far above G on soft edges (kills pink cast)
    e2 = np.minimum(F[..., 0], F[..., 2]) - F[..., 1]
    over = np.clip(e2 - 16.0, 0.0, None) * 0.5 * w_d
    F[..., 0] = np.clip(F[..., 0] - over, 0.0, 255.0)
    F[..., 2] = np.clip(F[..., 2] - over, 0.0, 255.0)

    # drop faint generator haze (< 5 % alpha) so it cannot pollute the bbox
    alpha[alpha < 0.05] = 0.0

    # --- connected components of the dark/opaque silhouette (for speck removal) ---
    hard = alpha > 0.15
    comps_big = components(alpha > 0.5, collect_limit=1)          # real silhouette parts (for reporting)
    comps_big.sort(key=lambda c: c[0], reverse=True)
    comps = components(hard, collect_limit=64)
    comps.sort(key=lambda c: c[0], reverse=True)
    removed_specks = 0
    for area, bbox, pix in comps:
        if area < 48 and pix:
            for (yy, xx) in pix:
                alpha[yy, xx] = 0.0
            removed_specks += area

    # --- enclosed hole detection (transparent islands not reachable from border) ---
    free = alpha < 0.5
    reach = flood_from_border(free)
    holes_mask = free & ~reach
    hole_px = int(holes_mask.sum())
    hole_comps = components(holes_mask, collect_limit=401) if hole_px else []
    hole_comps.sort(key=lambda c: c[0], reverse=True)
    # fill tiny enclosed holes (<= 400 raw px, e.g. accidental key-through specks) with bleed colour
    filled_holes = 0
    for area, bbox, pix in hole_comps:
        if area <= 400 and pix:
            for (yy, xx) in pix:
                alpha[yy, xx] = 1.0
            filled_holes += area

    # --- colour bleed into transparent area ---
    valid = (alpha > 0.5).astype(np.float32)
    bleed = F * valid[..., None]
    denom = valid.copy()
    for _ in range(28):
        num = box_blur(bleed, 3)
        den = box_blur(denom, 3)
        newly = (denom < 0.5) & (den > 0.02)
        if not newly.any():
            break
        col = num / np.maximum(den, 1e-4)[..., None]
        bleed[newly] = col[newly]
        denom[newly] = 1.0
    # for any still-unfilled pixel use the mean opaque colour
    if (denom < 0.5).any():
        mean_col = (F * valid[..., None]).sum(axis=(0, 1)) / max(valid.sum(), 1.0)
        bleed[denom < 0.5] = mean_col
    w_fg = smoothstep(0.04, 0.30, alpha)[..., None]
    F_out = w_fg * F + (1.0 - w_fg) * bleed

    # --- tight bbox: based on the solid silhouette (alpha > 0.5) padded by 3 raw px for the AA fringe ---
    # Bottom-flush modes ("hero", "peek") do NOT pad below the silhouette, so the last canvas row
    # ends on solid artwork pixels (no 1-3 px transparent gap under the cut line / dress hem).
    ys, xs = np.nonzero(alpha > 0.5)
    mode = spec["mode"]
    pad = 3
    pad_b = 0 if mode in ("hero", "peek") else pad
    bx0, bx1 = max(0, int(xs.min()) - pad), min(w - 1, int(xs.max()) + pad)
    by0, by1 = max(0, int(ys.min()) - pad), min(h - 1, int(ys.max()) + pad_b)
    cw, ch = bx1 - bx0 + 1, by1 - by0 + 1

    # --- place into target canvas ---
    tw, th = spec["size"]
    if mode == "hero":
        top_pad = spec.get("margin_top", 6)          # small breathing room above hat / ahoge
        scale = min(tw / cw, (th - top_pad) / ch)
        nw, nh = max(1, round(cw * scale)), max(1, round(ch * scale))
        px = (tw - nw) // 2
        py = th - nh                       # bottom-aligned, flush with bottom edge
    elif mode == "peek":
        mx, mt = spec.get("margin_x", 8), spec.get("margin_top", 6)
        scale = min((tw - 2 * mx) / cw, (th - mt) / ch)
        nw, nh = max(1, round(cw * scale)), max(1, round(ch * scale))
        px = (tw - nw) // 2
        py = th - nh                       # bottom-aligned, flush with bottom edge
    else:
        m = spec.get("margin", 12)
        scale = min((tw - 2 * m) / cw, (th - 2 * m) / ch)
        nw, nh = max(1, round(cw * scale)), max(1, round(ch * scale))
        px = (tw - nw) // 2
        py = (th - nh) // 2

    Fc = F_out[by0:by1 + 1, bx0:bx1 + 1]
    ac = alpha[by0:by1 + 1, bx0:bx1 + 1]
    rgb_s, a_s = resize_rgba_premult(Fc, ac, (nw, nh))

    canvas = np.zeros((th, tw, 4), np.float32)
    canvas[..., :3] = 0.0
    canvas[py:py + nh, px:px + nw, :3] = rgb_s
    canvas[py:py + nh, px:px + nw, 3] = a_s * 255.0
    out8 = np.clip(canvas + 0.5, 0, 255).astype(np.uint8)
    # clean residual tiny alpha noise from resampling ringing
    tiny = out8[..., 3] < 4
    out8[tiny, 3] = 0

    out_path = os.path.join(HERE, name + ".webp")
    Image.fromarray(out8, "RGBA").save(out_path, "WEBP", quality=95, method=6, alpha_quality=100, exact=False)
    os.makedirs(PUB, exist_ok=True)
    shutil.copyfile(out_path, os.path.join(PUB, name + ".webp"))

    # --- diagnostics ---
    os.makedirs(DIAG, exist_ok=True)
    rgba = Image.open(out_path).convert("RGBA")
    arr = np.asarray(rgba, np.float32) / 255.0
    for tag, bgc in (("light", (245, 250, 255)), ("dark", (15, 26, 46)), ("pinkish", (236, 120, 190))):
        bg = np.array(bgc, np.float32) / 255.0
        comp = arr[..., :3] * arr[..., 3:4] + bg * (1 - arr[..., 3:4])
        Image.fromarray((np.clip(comp, 0, 1) * 255 + 0.5).astype(np.uint8)).save(os.path.join(DIAG, f"{name}_{tag}.png"))
    Image.fromarray(out8[..., 3], "L").save(os.path.join(DIAG, f"{name}_alpha.png"))

    al = out8[..., 3].astype(np.float32) / 255.0
    info = dict(
        raw=f"{w}x{h}", bg_s=round(bg_s, 1), field_resid=round(resid, 2),
        field_range=[round(float(bg_field[..., 1].min()), 1), round(float(bg_field[..., 1].max()), 1)],
        alpha_zero=round(float((al < 1e-3).mean()), 3), alpha_partial=round(float(((al >= 1e-3) & (al < 0.99)).mean()), 3),
        alpha_opaque=round(float((al >= 0.99).mean()), 3),
        comps=[(area, bx) for area, bx, _p in comps_big[:8]], n_comps=len(comps_big),
        removed_specks=removed_specks,
        holes_px=hole_px, n_hole_comps=len(hole_comps), filled_holes=filled_holes,
        bbox=(bx0, by0, bx1, by1), placed=(px, py, nw, nh), out=(tw, th),
        bytes=os.path.getsize(out_path),
    )
    if verbose:
        print(f"\n=== {name} ===")
        for k, v in info.items():
            print(f"  {k}: {v}")
    return info


def main():
    todo = sys.argv[1:] or list(ASSETS.keys())
    for name in todo:
        process(name, ASSETS[name])
    print("\nDONE:", ", ".join(todo))


if __name__ == "__main__":
    main()