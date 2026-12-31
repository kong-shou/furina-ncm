#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""Self-check for the 11 furina_flat RGBA assets (run after cutout_furina_flat.py).

Usage: python assets/furina_flat/verify_furina_flat.py
Exits 1 if any check fails.
"""
import hashlib
import os
import sys

import numpy as np
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
PUB = os.path.join(ROOT, "public", "assets", "furina_flat")
sys.path.insert(0, HERE)
from cutout_furina_flat import components, flood_from_border  # noqa: E402

# Enclosed transparent regions that remain INSIDE the silhouette bbox are expected wherever the
# artwork itself has see-through gaps surrounded by curls / akimbo arms / ribbon bow loops /
# twin-tail loops. Every such region >= 40 px was rendered and reviewed by eye in
# qa/holes_review_sheet1.png + qa/holes_review_sheet2.png (red-tinted zooms on a soft pink backdrop):
# all are genuine backdrop seen through loops, none is a punched hole in white hair / cloth /
# eye-white. Regions smaller than 40 px are listed here after individual zoom review (same sheets);
# exact (area, bbox) keys make this a regression lock.
BIG_GAP_OK = 40          # px at final resolution; structural gaps, visually reviewed
REVIEWED_SMALL_GAPS = {
    "hero_day": {(6, (204, 552, 207, 554)), (2, (614, 414, 615, 414)), (2, (188, 543, 189, 543)),
                 (1, (591, 148, 591, 148)), (1, (679, 265, 679, 265)), (1, (678, 266, 678, 266)),
                 (1, (261, 338, 261, 338)), (1, (260, 339, 260, 339)), (1, (563, 446, 563, 446)),
                 (1, (203, 555, 203, 555)), (1, (202, 556, 202, 556))},
    "hero_night": {(23, (263, 214, 274, 220)), (2, (424, 489, 425, 489)), (1, (262, 213, 262, 213)),
                   (1, (220, 516, 220, 516)), (1, (219, 517, 219, 517))},
    "chibi_pause": {(14, (192, 372, 196, 376)), (1, (191, 377, 191, 377))},
    "chibi_poke": {(1, (195, 312, 195, 312)), (1, (266, 466, 266, 466))},
    # salon v2 (redrawn from the official PV screenshots): usher / chevalmarin / crabaletta have
    # zero enclosed gaps at 256 px; their old v1 whitelist entries were removed.
}

TARGETS = {
    "hero_day": (720, 560, True, True),
    "hero_night": (720, 560, True, True),
    "chibi_play": (512, 512, False, False),
    "chibi_pause": (512, 512, False, False),
    "chibi_poke": (512, 512, False, False),
    "chibi_peek": (512, 320, True, False),
    "chibi_empty": (512, 512, False, False),
    "salon_usher": (256, 256, False, False),
    "salon_chevalmarin": (256, 256, False, False),
    "salon_crabaletta": (256, 256, False, False),
    "salon_singer": (256, 256, False, False),
}

FAILS = []


def check(cond, msg):
    if not cond:
        FAILS.append(msg)
        print("  [FAIL]", msg)
    return cond


def sha(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


print(f"{'asset':18s} {'size':>9s} {'bytes':>8s} {'zero':>5s} {'part':>5s} {'opaq':>5s} {'edgeB-R':>8s} {'holes':>5s} {'bottomRow':>9s} sha256")
rows = []
for name, (tw, th, bottom_flush, _top_hero) in TARGETS.items():
    p = os.path.join(HERE, name + ".webp")
    pp = os.path.join(PUB, name + ".webp")
    ok = os.path.isfile(p)
    check(ok, f"{name}.webp missing in assets/furina_flat")
    if not ok:
        continue
    check(os.path.isfile(pp), f"{name}.webp missing in public/assets/furina_flat")
    if os.path.isfile(pp):
        check(sha(p) == sha(pp), f"{name}: public copy differs from hq")
    im = Image.open(p)
    im.load()
    check(im.format == "WEBP", f"{name}: format {im.format} != WEBP")
    check(im.mode == "RGBA", f"{name}: mode {im.mode} != RGBA")
    check(im.size == (tw, th), f"{name}: size {im.size} != {(tw, th)}")
    arr = np.asarray(im.convert("RGBA"), np.float32)
    a = arr[..., 3] / 255.0
    rgb = arr[..., :3]
    zero = float((a < 0.01).mean())
    part = float(((a >= 0.01) & (a < 0.99)).mean())
    opaq = float((a >= 0.99).mean())
    s = np.minimum(rgb[..., 0], rgb[..., 2]) - rgb[..., 1]

    # 1) alpha sanity
    check(zero > 0.15, f"{name}: too little transparency ({zero:.3f})")
    check(0.004 < part < 0.25, f"{name}: partial-alpha fraction odd ({part:.4f})")
    check(opaq > 0.10, f"{name}: opaque body too small ({opaq:.3f})")

    # 2) corners fully transparent -> no watermark / logo / dust
    c = 8
    corner_max = float(max(a[:c, :c].max(), a[:c, -c:].max(), a[-c:, :c].max(), a[-c:, -c:].max()))
    check(corner_max == 0.0, f"{name}: corner alpha not zero (max {corner_max:.3f})")

    # 3) framing
    if bottom_flush:
        br = a[-1]
        n_bottom = int((br > 0.5).sum())
        check(n_bottom > 4, f"{name}: bottom row not flush with content (opaque px {n_bottom})")
        check(float(a[-1].max()) > 0.6, f"{name}: bottom row max alpha too low")
    else:
        # centred assets: equal-ish margins (allow 3px asymmetry), nothing touching borders
        ys, xs = np.nonzero(a > 0.5)
        check(ys.min() >= 3 and xs.min() >= 3 and ys.max() <= th - 4 and xs.max() <= tw - 4,
              f"{name}: touches canvas border (bbox {xs.min()},{ys.min()}..{xs.max()},{ys.max()})")
    # top row transparent for hero (breathing room above hat/ahoge)
    if name.startswith("hero"):
        check(float(a[0].max()) == 0.0, f"{name}: top row not empty (max {float(a[0].max()):.3f})")
    if name == "chibi_peek":
        check(float(a[0].max()) == 0.0, "chibi_peek: top row not empty")

    # 4) enclosed transparent regions inside the silhouette: only reviewed structural gaps are
    #    accepted (hair curls, akimbo arm gaps, bow loops, twin-tail loops). Any new/unreviewed
    #    region (e.g. a pinhole punched into white hair / cloth / eye-white) fails the check.
    free = a < 0.5
    reach = flood_from_border(free)
    hole_mask = free & ~reach
    holes = int(hole_mask.sum())
    hole_comps = components(hole_mask, collect_limit=100000) if holes else []
    hole_comps.sort(key=lambda c: c[0], reverse=True)
    allowed_small = REVIEWED_SMALL_GAPS.get(name, set())
    unlisted = [(area, bbox) for area, bbox, _p in hole_comps
                if area < BIG_GAP_OK and (area, tuple(int(v) for v in bbox)) not in allowed_small]
    check(not unlisted, f"{name}: unreviewed enclosed transparent regions {unlisted[:6]}")
    check(holes / float(tw * th) < 0.06, f"{name}: enclosed gaps cover too much ({holes} px)")
    big_gaps = sum(area for area, _b, _p in hole_comps if area >= BIG_GAP_OK)
    if holes:
        print(f"  [info] {name}: enclosed gaps {holes} px in {len(hole_comps)} regions "
              f"({big_gaps} px structural + {holes - big_gaps} px reviewed tiny slivers)")

    # 5) colour decontamination: partial-alpha rim must not be pink (min(R,B)-G high = magenta)
    pa = (a > 0.05) & (a < 0.95)
    edge_s = float(s[pa].mean()) if pa.any() else 0.0
    check(edge_s < 24.0, f"{name}: partial-alpha edge still pinkish (mean s={edge_s:.1f})")
    # transparent pixels' hidden RGB must not be backdrop pink either
    tr = a < 0.01
    tr_s = float(s[tr].mean()) if tr.any() else 0.0
    check(tr_s < 20.0, f"{name}: hidden RGB under alpha=0 still pink (mean s={tr_s:.1f})")
    # opaque pixels: ensure real colour variety (not blank)
    op = a >= 0.99
    check(float(rgb[op].std()) > 25.0, f"{name}: opaque area looks flat/empty")

    bottom_txt = f"{int((a[-1] > 0.5).sum())}px" if bottom_flush else "-"
    rows.append((name, f"{tw}x{th}", os.path.getsize(p), zero, part, opaq, edge_s, holes, bottom_txt, sha(p)[:12]))
    print(f"{name:18s} {tw}x{th:>3d} {os.path.getsize(p):8d} {zero:5.3f} {part:5.3f} {opaq:5.3f} {edge_s:8.2f} {holes:5d} {bottom_txt:>9s} {sha(p)[:12]}")

print("\n== SUMMARY ==")
if FAILS:
    print(f"RESULT: FAILED ({len(FAILS)})")
    for f in FAILS:
        print("  -", f)
    sys.exit(1)
print(f"RESULT: ALL CHECKS PASSED for {len(rows)} assets")
