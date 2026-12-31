#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""Final self-check for the FurinaNCM HQ layered visual assets.

Usage:  python assets/hq/verify_hq_assets.py [--sheet PATH]

Checks (fails with exit code 1 if any check fails):
  1. existence + sha256 sync of every deliverable (assets/hq, public/assets, assets/default_cover.webp)
  2. format / dimensions / mode of every deliverable
  3. RGBA alpha sanity of the two cloud layers (zero / partial / opaque fractions,
     transparent corners, no hard alpha cuts on the top edge, bright RGB under alpha=0)
  4. four-side wrap seam metric of caustics + normal map (edge discontinuity vs
     interior neighbour discontinuity) -- ratio close to or below 1 means seamless
  5. tangent-space normal map unit length after WebP decode + OpenGL (+Y) hemisphere
  6. corner statistics (watermark guard) for the cover and the caustics texture
Optionally writes a contact sheet of the decoded finals for visual review.
"""
import hashlib
import os
import sys

import numpy as np
from PIL import Image

HQ = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HQ, "..", ".."))
ASSETS = os.path.join(ROOT, "assets")
PUBLIC = os.path.join(ROOT, "public", "assets")

FAILS = []
WARNS = []


def check(cond, msg):
    tag = "PASS" if cond else "FAIL"
    print(f"  [{tag}] {msg}")
    if not cond:
        FAILS.append(msg)


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def decode(path):
    im = Image.open(path)
    im.load()
    return im


def seam_ratio(gray_or_rgb, axis):
    """wrap discontinuity (last row/col -> first row/col) vs interior neighbour mean abs diff."""
    x = gray_or_rgb.astype(np.float32)
    if axis == 0:  # vertical wrap: row[-1] vs row[0]
        wrap = np.abs(x[0] - x[-1]).mean()
        inter = np.abs(np.diff(x, axis=0)).mean()
    else:  # horizontal wrap: col[-1] vs col[0]
        wrap = np.abs(x[:, 0] - x[:, -1]).mean()
        inter = np.abs(np.diff(x, axis=1)).mean()
    return float(wrap), float(inter), float(wrap / max(inter, 1e-6))


def main():
    want_sheet = None
    if "--sheet" in sys.argv:
        want_sheet = sys.argv[sys.argv.index("--sheet") + 1]

    print("== 1. Raw sources ==")
    raws = {
        "clouds_hero_raw.png": (2048, 1152),
        "clouds_cirrus_raw.png": (2048, 1152),
        "water_caustics_hq_raw.png": (1536, 1536),
        "furina_cover_clean_raw.png": (1536, 1536),
    }
    for name, size in raws.items():
        p = os.path.join(HQ, name)
        ok = os.path.isfile(p)
        check(ok, f"raw {name} exists")
        if ok:
            im = decode(p)
            check(im.size == size, f"raw {name} size {im.size} == {size}")
            print(f"         {os.path.getsize(p):,} bytes  sha256={sha256(p)[:12]}")

    print("\n== 2. Deliverables: existence / dimensions / sync ==")
    finals = {
        "clouds_hero.webp": dict(size=(1600, 900), mode="RGBA", pub=True),
        "clouds_cirrus.webp": dict(size=(1600, 600), mode="RGBA", pub=True),
        "water_caustics_1024.webp": dict(size=(1024, 1024), mode="RGB", pub=True),
        "water_normal_1024.webp": dict(size=(1024, 1024), mode="RGB", pub=True),
        "default_cover.webp": dict(size=(768, 768), mode="RGB", pub=True, cover_copy=True),
    }
    imgs = {}
    for name, spec in finals.items():
        p = os.path.join(HQ, name)
        pp = os.path.join(PUBLIC, name)
        ok = os.path.isfile(p)
        check(ok, f"hq/{name} exists")
        if not ok:
            continue
        im = decode(p)
        imgs[name] = im
        check(im.size == spec["size"], f"{name} size {im.size} == {spec['size']}")
        check(im.mode == spec["mode"], f"{name} mode {im.mode} == {spec['mode']}")
        check(os.path.isfile(pp), f"public/assets/{name} exists")
        if os.path.isfile(pp):
            h1, h2 = sha256(p), sha256(pp)
            check(h1 == h2, f"{name} public copy sha256 matches hq ({h1[:12]})")
        if spec.get("cover_copy"):
            cp = os.path.join(ASSETS, "default_cover.webp")
            check(os.path.isfile(cp), "assets/default_cover.webp exists")
            if os.path.isfile(cp):
                check(sha256(cp) == sha256(p), "assets/default_cover.webp == assets/hq/default_cover.webp")
        print(f"         {os.path.getsize(p):,} bytes  sha256={sha256(p)[:12]}  format={Image.open(p).format}")

    print("\n== 3. Cloud layers: RGBA alpha sanity ==")
    for name in ("clouds_hero.webp", "clouds_cirrus.webp"):
        if name not in imgs:
            continue
        a = np.asarray(imgs[name].convert("RGBA"), np.float32) / 255.0
        al = a[..., 3]
        h, w = al.shape
        zero = float((al < 1e-4).mean())
        partial = float(((al > 1e-4) & (al < 0.999)).mean())
        opaque = float((al >= 0.999).mean())
        print(f"  {name}: alpha zero={zero:.3f} partial={partial:.3f} opaque={opaque:.3f}")
        check(zero > 0.30, f"{name} has generous fully transparent sky area ({zero:.3f})")
        check(partial > 0.05, f"{name} has soft anti-aliased partial alpha ({partial:.3f})")
        check(opaque > 0.10, f"{name} has solid cloud body ({opaque:.3f})")
        # borders: all drifted-away edges must end at alpha 0 (eased fade), no hard cut.
        # hero is anchored to the bottom of the viewport (cloud rises from below the frame),
        # so its bottom row is intentionally opaque; cirrus fades on all four sides.
        bottom_anchored = (name == "clouds_hero.webp")
        check(float(al[0, :].max()) == 0.0, f"{name} top row fully transparent (max={float(al[0, :].max()):.4f})")
        check(float(al[:, 0].max()) == 0.0 and float(al[:, -1].max()) == 0.0,
              f"{name} left/right border columns fully transparent (eased fade to 0)")
        if not bottom_anchored:
            check(float(al[-1, :].max()) == 0.0, f"{name} bottom row fully transparent (max={float(al[-1, :].max()):.4f})")
        check(float(al[:4, :].mean()) < 0.03 and float(al[:, :4].mean()) < 0.03 and float(al[:, -4:].mean()) < 0.03,
              f"{name} outer 4px fade-in strip nearly empty "
              f"(top={float(al[:4, :].mean()):.4f}, left={float(al[:, :4].mean()):.4f}, right={float(al[:, -4:].mean()):.4f})")
        if bottom_anchored:
            check(float(al[:8, :].max()) == 0.0, f"{name} top 8 rows fully transparent (sky above cloud tower)")
        else:
            check(float(al[-4:, :].mean()) < 0.03, f"{name} bottom 4px fade-out strip nearly empty (mean={float(al[-4:, :].mean()):.4f})")
        # transparent pixels must not carry dark / dirty colour (WEBP stores them as cloud white)
        rgb = a[..., :3] * 255.0
        tr = al < 0.01
        if tr.any():
            mean_rgb = rgb[tr].mean()
            check(mean_rgb > 200.0, f"{name} colour under alpha=0 is cloud white (mean={mean_rgb:.1f}, min-channel mean ok)")
        # no pure-blue sky leftovers on partial-alpha pixels: blue channel not wildly above red
        pa = (al > 0.05) & (al < 0.995)
        if pa.any():
            b_excess = float((rgb[..., 2][pa] - rgb[..., 0][pa]).mean())
            print(f"  {name}: partial-alpha mean(B-R)={b_excess:.1f}  (raw blue sky B-R ~ 130-160)")
            check(b_excess < 60.0, f"{name} partial-alpha rim despilled (mean B-R {b_excess:.1f} < 60, i.e. < half of raw sky spill)")

    print("\n== 4. Caustics seamless wrap metric ==")
    if "water_caustics_1024.webp" in imgs:
        c = np.asarray(imgs["water_caustics_1024.webp"].convert("L"), np.float32) / 255.0
        check(float(c.mean()) < 0.35, f"caustics is dark-field texture (mean luma {float(c.mean()):.3f})")
        check(float(c.max()) > 0.85, f"caustics has bright light threads (max luma {float(c.max()):.3f})")
        wy, iy, ry = seam_ratio(c, 0)
        wx, ix, rx = seam_ratio(c, 1)
        print(f"  vertical wrap  (row 0 vs row -1): diff={wy:.5f}  interior mean={iy:.5f}  ratio={ry:.2f}")
        print(f"  horizontal wrap(col 0 vs col -1): diff={wx:.5f}  interior mean={ix:.5f}  ratio={rx:.2f}")
        check(ry <= 1.25, f"caustics vertical seam ratio {ry:.2f} <= 1.25 (seamless)")
        check(rx <= 1.25, f"caustics horizontal seam ratio {rx:.2f} <= 1.25 (seamless)")
        # 2x2 tiling seam check: wrap-around diff in the tiled image equals wrap diff above
        # Watermark guard: after the 48px crop, every corner block must still be structured
        # caustic texture (bright threads + dark cells -> std well above 0, peak > 0.7, not a
        # flat/blanked badge plate). Corner blocks are dark-cell-dependent, so we do NOT require
        # their mean to match the global mean; raw corners were also inspected visually.
        gm, gs = float(c.mean()), float(c.std())
        for tag, sl in (("TL", (slice(0, 64), slice(0, 64))), ("TR", (slice(0, 64), slice(-64, None))),
                        ("BL", (slice(-64, None), slice(0, 64))), ("BR", (slice(-64, None), slice(-64, None)))):
            blk = c[sl]
            bm, bs = float(blk.mean()), float(blk.std())
            print(f"  corner {tag} 64px: mean={bm:.3f} std={bs:.3f} max={float(blk.max()):.3f}  (global mean={gm:.3f} std={gs:.3f})")
            check(bs > 0.05 and bm > 0.03, f"caustics corner {tag} is live texture, not a flat/blank plate")
        # peak brightness present in every corner -> light threads run through all corners, no blanked block
        for tag, sl in (("TL", (slice(0, 64), slice(0, 64))), ("TR", (slice(0, 64), slice(-64, None))),
                        ("BL", (slice(-64, None), slice(0, 64))), ("BR", (slice(-64, None), slice(-64, None)))):
            check(float(c[sl].max()) > 0.7, f"caustics corner {tag} carries light threads (max={float(c[sl].max()):.3f})")

    print("\n== 5. Normal map: tangent-space validity + seam ==")
    if "water_normal_1024.webp" in imgs:
        n = np.asarray(imgs["water_normal_1024.webp"].convert("RGB"), np.float32) / 255.0
        v = n * 2.0 - 1.0
        ln = np.linalg.norm(v, axis=-1)
        print(f"  vector length: mean={float(ln.mean()):.4f} min={float(ln.min()):.4f} max={float(ln.max()):.4f}")
        check(abs(float(ln.mean()) - 1.0) < 0.01, f"normal unit length mean {float(ln.mean()):.4f} within 1% of 1")
        check(float(ln.min()) > 0.97 and float(ln.max()) < 1.03, "normal vector length range 0.97..1.03")
        check(float(v[..., 2].min()) > 0.0, f"normal Z always positive (min z={float(v[..., 2].min()):.3f})")
        check(abs(float(v[..., 0].mean())) < 0.02 and abs(float(v[..., 1].mean())) < 0.02,
              f"normal XY balanced around 0 (mean x={float(v[..., 0].mean()):+.3f}, y={float(v[..., 1].mean()):+.3f})")
        check(float(np.abs(v[..., 0]).max()) > 0.5 and float(np.abs(v[..., 1]).max()) > 0.5,
              f"normal map has real relief (max |x|={float(np.abs(v[..., 0]).max()):.2f}, |y|={float(np.abs(v[..., 1]).max()):.2f})")
        # seam: encode back to 0..255 and compare wrap vs interior on raw RGB too
        ny, iy, ry = seam_ratio(n, 0)
        nx, ix, rx = seam_ratio(n, 1)
        print(f"  vertical wrap  ratio={ry:.2f} (wrap diff {ny:.5f} / interior {iy:.5f})")
        print(f"  horizontal wrap ratio={rx:.2f} (wrap diff {nx:.5f} / interior {ix:.5f})")
        check(ry <= 1.25, f"normal vertical seam ratio {ry:.2f} <= 1.25")
        check(rx <= 1.25, f"normal horizontal seam ratio {rx:.2f} <= 1.25")

    print("\n== 6. Cover: dimensions / corner watermark guard ==")
    if "default_cover.webp" in imgs:
        cv = np.asarray(imgs["default_cover.webp"].convert("RGB"), np.float32) / 255.0
        h, w, _ = cv.shape
        sat = cv.max(-1) - cv.min(-1)
        for tag, sl in (("TL", (slice(0, 64), slice(0, 64))), ("TR", (slice(0, 64), slice(w - 64, w))),
                        ("BL", (slice(h - 64, h), slice(0, 64))), ("BR", (slice(h - 64, h), slice(w - 64, w)))):
            m = float(cv[sl].mean())
            s = float(sat[sl].mean())
            print(f"  corner {tag}: mean luma={m:.3f} mean sat={s:.3f}")
        # the corners are part of the water vortex; no pure-white/black opaque plate expected
        for tag, sl in (("TL", (slice(0, 40), slice(0, 40))), ("TR", (slice(0, 40), slice(w - 40, w))),
                        ("BL", (slice(h - 40, h), slice(0, 40))), ("BR", (slice(h - 40, h), slice(w - 40, w)))):
            v = cv[sl]
            check(not (float(v.min()) > 0.93 or float(v.max()) < 0.08), f"corner {tag} has no solid badge plate")
        check(w == 768 and h == 768, "cover is 768x768")

    if want_sheet and imgs:
        tiles = []
        for name in ("clouds_hero.webp", "clouds_cirrus.webp"):
            im = imgs[name].convert("RGBA")
            bg = Image.new("RGBA", im.size, (86, 160, 232, 255))
            comp = Image.alpha_composite(bg, im).convert("RGB").resize((800, int(800 * im.size[1] / im.size[0])), Image.Resampling.LANCZOS)
            tiles.append(comp)
        cv = imgs["default_cover.webp"].convert("RGB").resize((400, 400), Image.Resampling.LANCZOS)
        cs = imgs["water_caustics_1024.webp"].convert("RGB").resize((400, 400), Image.Resampling.LANCZOS)
        nm = imgs["water_normal_1024.webp"].convert("RGB").resize((400, 400), Image.Resampling.LANCZOS)
        row2 = Image.new("RGB", (1200, 400), (0, 0, 0))
        row2.paste(cv, (0, 0)); row2.paste(cs, (400, 0)); row2.paste(nm, (800, 0))
        W = 1200
        H = sum(t.size[1] for t in tiles) + 400
        sheet = Image.new("RGB", (W, H), (12, 16, 24))
        y = 0
        for t in tiles:
            t2 = t.resize((1200, int(1200 * t.size[1] / t.size[0])), Image.Resampling.LANCZOS)
            sheet.paste(t2, (0, y)); y += t2.size[1]
        sheet.paste(row2, (0, y))
        sheet.save(want_sheet)
        print(f"\ncontact sheet written: {want_sheet}")

    print("\n== SUMMARY ==")
    if FAILS:
        print(f"RESULT: FAILED ({len(FAILS)} check(s))")
        for f in FAILS:
            print("  -", f)
        return 1
    print("RESULT: ALL CHECKS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())