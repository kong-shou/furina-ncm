from __future__ import annotations

import io
import os
import struct
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_SRC = os.environ.get("FURINA_ICON_SRC")
OUT_DIR = REPO_ROOT / "src-tauri" / "icons"
PREVIEW_PATH = REPO_ROOT / "assets" / "raw" / "furina_icon_preview.png"
SIZES = [16, 24, 32, 48, 64, 128, 256]


def resize_rgba_premultiplied(im: Image.Image, size: int) -> Image.Image:
    arr = np.array(im, dtype=np.float32)
    alpha = arr[:, :, 3:4] / 255.0
    rgb_pre = arr[:, :, :3] * alpha
    pre = np.concatenate([rgb_pre, arr[:, :, 3:4]], axis=2)

    channels = []
    for c in range(4):
        ch = Image.fromarray(pre[:, :, c], mode="F").resize((size, size), Image.Resampling.LANCZOS)
        channels.append(np.clip(np.array(ch, dtype=np.float32), 0.0, 255.0))

    out = np.stack(channels, axis=2)
    out_a = out[:, :, 3:4] / 255.0
    safe_a = np.where(out_a > 1e-4, out_a, 1.0)
    out_rgb = np.where(out_a > 1e-4, out[:, :, :3] / safe_a, 0.0)
    res = np.concatenate([np.clip(out_rgb, 0, 255), np.clip(out[:, :, 3:4], 0, 255)], axis=2).astype(np.uint8)
    res[res[:, :, 3] == 0, :3] = 0
    res_im = Image.fromarray(res, mode="RGBA")

    if size <= 48:
        rgb_part = res_im.convert("RGB").filter(ImageFilter.UnsharpMask(radius=0.6, percent=55, threshold=4))
        a_part = res_im.getchannel("A")
        res_im = Image.merge("RGBA", (*rgb_part.split(), a_part))
    return res_im


def write_multi_size_ico(frames: dict[int, Image.Image], ico_path: Path) -> None:
    entries: list[bytes] = []
    blobs: list[bytes] = []
    offset = 6 + 16 * len(SIZES)

    for size in SIZES:
        buf = io.BytesIO()
        frames[size].save(buf, format="PNG", optimize=True)
        blob = buf.getvalue()
        dim = 0 if size >= 256 else size
        entries.append(struct.pack("<BBBBHHII", dim, dim, 0, 0, 1, 32, len(blob), offset))
        blobs.append(blob)
        offset += len(blob)

    with open(ico_path, "wb") as f:
        f.write(struct.pack("<HHH", 0, 1, len(SIZES)))
        for entry in entries:
            f.write(entry)
        for blob in blobs:
            f.write(blob)


def main() -> None:
    raw = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_SRC
    if not raw:
        raise SystemExit("Usage: python scripts/build-icon.py <source.png>  (or set FURINA_ICON_SRC)")
    src_path = Path(raw)
    if not src_path.exists():
        raise FileNotFoundError(f"Source image not found: {src_path}")

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    PREVIEW_PATH.parent.mkdir(parents=True, exist_ok=True)

    img = Image.open(src_path).convert("RGBA")
    arr = np.array(img, dtype=np.uint8)
    alpha = arr[:, :, 3]
    arr[alpha <= 8, 3] = 0
    arr[alpha <= 8, :3] = 0

    clean = Image.fromarray(arr, mode="RGBA")
    ys, xs = np.where(arr[:, :, 3] > 16)
    x0, y0, x1, y1 = int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1
    crop = clean.crop((x0, y0, x1, y1))
    cw, ch = crop.size
    print(f"Tight crop: {cw}x{ch} from ({x0},{y0})-({x1},{y1})")

    side = int(round(max(cw, ch) * 1.04))
    canvas = Image.new("RGBA", (side, side), (0, 0, 0, 0))
    ox = (side - cw) // 2
    oy = (side - ch) // 2
    canvas.paste(crop, (ox, oy), crop)
    print(f"Square canvas: {side}x{side}, offset: ({ox},{oy})")

    frames = {s: resize_rgba_premultiplied(canvas, s) for s in SIZES}

    frames[32].save(OUT_DIR / "32x32.png", optimize=True)
    frames[128].save(OUT_DIR / "128x128.png", optimize=True)
    ico_path = OUT_DIR / "icon.ico"
    write_multi_size_ico(frames, ico_path)

    for fn in ("32x32.png", "128x128.png"):
        p = OUT_DIR / fn
        im = Image.open(p).convert("RGBA")
        a = np.array(im)[:, :, 3]
        corners = [int(a[0, 0]), int(a[0, -1]), int(a[-1, 0]), int(a[-1, -1])]
        print(f"{fn}: {im.size}, bytes={p.stat().st_size}, corners_alpha={corners}")

    ico_check = Image.open(ico_path)
    print(f"icon.ico: bytes={ico_path.stat().st_size}, sizes={sorted(ico_check.info.get('sizes', []))}")
    with open(ico_path, "rb") as f:
        _, typ, cnt = struct.unpack("<HHH", f.read(6))
        print(f"ICO header: type={typ}, count={cnt}")
        for i in range(cnt):
            ent = struct.unpack("<BBBBHHII", f.read(16))
            print(f"  frame {i}: {ent[0] or 256}x{ent[1] or 256}, bpp={ent[5]}, bytes={ent[6]}")

    sheet = Image.new("RGBA", (620, 220), (24, 34, 52, 255))
    sheet.paste(Image.new("RGBA", (620, 110), (235, 240, 248, 255)), (0, 110))
    x = 20
    for s in (16, 24, 32, 48, 64, 128):
        sheet.alpha_composite(frames[s], (x, (110 - s) // 2))
        sheet.alpha_composite(frames[s], (x, 110 + (110 - s) // 2))
        x += max(s, 32) + 18
    sheet.convert("RGB").save(PREVIEW_PATH)
    print(f"Preview saved: {PREVIEW_PATH}")


if __name__ == "__main__":
    main()
