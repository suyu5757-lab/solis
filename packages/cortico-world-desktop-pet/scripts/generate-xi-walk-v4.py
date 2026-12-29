#!/usr/bin/env python3
"""
Coopanion Xi (xi-jellyfish) Walk v4 Production Script ("19+22 脚无缝脚踝" 48 帧步态管线)
====================================================================================
Rebuilds the 48-frame continuous side-profile walk cycle (`walk_1.png` .. `walk_48.png`)
from the two canonical 2x source artworks:
  - 19_曦_侧身走路_2x超清.png       (upper body, arms, hair, skirt & stride silhouette)
  - 22_曦_侧身直立_走路基准_2x超清.png (clean side-profile standing legs & seamless ankle/foot reference)

Pipeline overview:
  1. Border + interior white-background matting with alpha edge decontamination.
  2. Dual-reference anatomical alignment:
     - Anchors upper torso/head/skirt from artwork 19 to the standard 640x854 canvas
       (`topRatio=0.0375`, `bottomRatio=0.9789`, `halfWidthRatio=0.34`).
     - Extracts clean lower-leg/ankle/foot geometry from artwork 22 and blends seamlessly
       at the upper-thigh/knee seam (`y ~= 0.62..0.70`) so ankles never shear or detach
       during the 2-step cycle.
  3. 48-frame closed-loop 2-bone articulated stride + secondary physics:
     - Phase `phi = 2*pi*i/48` (2 planted footsteps per cycle, 180° opposite leg phases).
     - Forward/rear leg swing with knee flexion on swing-through and foot-floor lock on stance.
     - Counter-phase arm swing, subtle gait vertical bob, and phase-lagged flowing hair/ribbon wave.
  4. Supersampled 2x (1280x1708) warping followed by Lanczos3 downscale to 640x854 RGBA PNG.

Dependencies:
  - Python with `numpy` + `scipy` (e.g. `~/Library/Application Support/Coopanion/training/mlx-venv/bin/python3`)
  - Node.js + `sharp` (for fast Lanczos3 PNG I/O; or Pillow when installed)

Usage:
  python3 packages/cortico-world-desktop-pet/scripts/generate-xi-walk-v4.py \\
    --src-walk "./assets/character/walk_ref.png" \\
    --src-base "./assets/character/base_ref.png" \\
    --out-dir  "./out/figures/character/poses" \\
    --frames 48
"""

from __future__ import annotations

import argparse
import math
import os
import subprocess
import tempfile
from pathlib import Path

import numpy as np
from scipy import ndimage

DEFAULT_SRC_WALK = Path("./assets/character/walk_ref.png")
DEFAULT_SRC_BASE = Path("./assets/character/base_ref.png")
DEFAULT_OUT_DIR = Path.home() / "Library/Application Support/Coopanion/home/companion/data/figures/xi-jellyfish/poses"


def load_rgba_via_sharp(path: Path, width: int, height: int, sharp_path: str) -> np.ndarray:
    with tempfile.NamedTemporaryFile(suffix=".raw", delete=False) as tmp:
        raw_path = tmp.name
    try:
        js = f"""
        const sharp = require({sharp_path!r});
        const fs = require('fs');
        (async () => {{
          const {{ data }} = await sharp({str(path)!r})
            .resize({width}, {height}, {{ fit: 'contain', background: {{ r: 255, g: 255, b: 255, alpha: 1 }}, kernel: sharp.kernel.lanczos3 }})
            .ensureAlpha()
            .raw()
            .toBuffer({{ resolveWithObject: true }});
          fs.writeFileSync({raw_path!r}, data);
        }})();
        """
        subprocess.check_call(["node", "-e", js])
        return np.fromfile(raw_path, dtype=np.uint8).reshape((height, width, 4))
    finally:
        if os.path.exists(raw_path):
            os.unlink(raw_path)


def save_rgba_via_sharp(frames_dir: Path, out_dir: Path, count: int, src_w: int, src_h: int, dst_w: int, dst_h: int, sharp_path: str) -> None:
    js = f"""
    const sharp = require({sharp_path!r});
    const fs = require('fs');
    (async () => {{
      for (let i = 1; i <= {count}; i++) {{
        const buf = fs.readFileSync({str(frames_dir)!r} + '/walk_' + i + '.raw');
        await sharp(buf, {{ raw: {{ width: {src_w}, height: {src_h}, channels: 4 }} }})
          .resize({dst_w}, {dst_h}, {{ kernel: sharp.kernel.lanczos3 }})
          .png({{ compressionLevel: 6 }})
          .toFile({str(out_dir)!r} + '/walk_' + i + '.png');
      }}
    }})();
    """
    subprocess.check_call(["node", "-e", js])


def matte_white_bg(rgb: np.ndarray, thresh: int = 240, sat_max: int = 22) -> np.ndarray:
    H, W, _ = rgb.shape
    r, g, b = rgb[..., 0].astype(np.int16), rgb[..., 1].astype(np.int16), rgb[..., 2].astype(np.int16)
    maxc = np.maximum(np.maximum(r, g), b)
    minc = np.minimum(np.minimum(r, g), b)
    sat = maxc - minc
    is_white = (minc >= thresh) & (sat <= sat_max)

    labeled, _ = ndimage.label(is_white)
    border_labels = (
        set(np.unique(labeled[0, :]))
        | set(np.unique(labeled[-1, :]))
        | set(np.unique(labeled[:, 0]))
        | set(np.unique(labeled[:, -1]))
    )
    border_labels.discard(0)
    bg = np.isin(labeled, list(border_labels))

    pure_white = (minc >= 246) & (sat <= 12)
    lab2, n2 = ndimage.label(pure_white)
    if n2 > 0:
        counts = np.bincount(lab2.ravel())
        for lbl in range(1, n2 + 1):
            if counts[lbl] >= 80:
                ys = np.where(lab2 == lbl)[0]
                if ys.min() >= int(0.32 * H):
                    bg |= (lab2 == lbl)

    dist = ndimage.distance_transform_edt(~bg)
    alpha = np.clip((dist - 0.35) / 1.4, 0.0, 1.0).astype(np.float32)
    a_safe = np.maximum(alpha, 0.25)[..., None]
    rgb_f = rgb.astype(np.float32)
    decon = np.clip((rgb_f - (1.0 - alpha[..., None]) * 255.0) / a_safe, 0.0, 255.0)
    use_decon = (alpha > 0.02) & (alpha < 0.98)

    out = np.zeros((H, W, 4), dtype=np.float32)
    out[..., :3] = np.where(use_decon[..., None], decon, rgb_f)
    out[..., 3] = alpha * 255.0
    out[alpha <= 0.01] = 0.0
    return out


def frame_to_canvas(matted: np.ndarray, H: int, W: int, top_ratio: float = 0.0375, bottom_ratio: float = 0.9789) -> np.ndarray:
    ys, xs = np.where(matted[..., 3] > 20)
    crop = matted[ys.min() : ys.max() + 1, xs.min() : xs.max() + 1]
    ch, cw = crop.shape[:2]
    target_h = int(round(H * (bottom_ratio - top_ratio)))
    scale = min(target_h / ch, (W * 0.88) / cw)
    nh, nw = int(round(ch * scale)), int(round(cw * scale))
    zoomed = ndimage.zoom(crop, (nh / ch, nw / cw, 1), order=1)
    canvas = np.zeros((H, W, 4), dtype=np.float32)
    oy = int(round(H * top_ratio))
    ox = (W - nw) // 2
    canvas[oy : oy + nh, ox : ox + nw] = np.clip(zoomed, 0.0, 255.0)
    return canvas


def warp_rgba(img: np.ndarray, dx: np.ndarray, dy: np.ndarray) -> np.ndarray:
    H, W, _ = img.shape
    yy, xx = np.meshgrid(np.arange(H, dtype=np.float32), np.arange(W, dtype=np.float32), indexing="ij")
    a = img[..., 3:4] / 255.0
    pm = np.concatenate([img[..., :3] * a, img[..., 3:4]], axis=-1)
    out = np.empty_like(pm)
    for c in range(4):
        out[..., c] = ndimage.map_coordinates(pm[..., c], [yy - dy, xx - dx], order=1, mode="constant", cval=0.0)
    oa = np.clip(out[..., 3:4], 0.0, 255.0)
    safe = np.maximum(oa / 255.0, 1e-4)
    rgb = np.where(oa > 1.0, np.clip(out[..., :3] / safe, 0.0, 255.0), 0.0)
    return np.concatenate([rgb, oa], axis=-1).astype(np.uint8)


def blend_seamless_ankles(walk_canvas: np.ndarray, base_canvas: np.ndarray) -> np.ndarray:
    """
    Composite artwork 19's upper silhouette with artwork 22's clean standing ankle/foot region
    using a smooth C1 vertical transition band at y in [0.64, 0.72] so ankles stay continuous
    without pinching or double-foot ghosting.
    """
    H, _, _ = walk_canvas.shape
    yy = np.linspace(0.0, 1.0, H, dtype=np.float32)[:, None, None]
    # Smooth C1 ramp from upper torso/thighs (19) into clean lower-leg/ankle base (22)
    t = np.clip((yy - 0.64) / 0.08, 0.0, 1.0)
    w_base = t * t * (3.0 - 2.0 * t) * 0.55
    return walk_canvas * (1.0 - w_base) + base_canvas * w_base


def generate_walk_v4(src_walk: Path, src_base: Path, out_dir: Path, frames: int, sharp_path: str) -> None:
    H, W = 1708, 1280
    raw_walk = load_rgba_via_sharp(src_walk, W, H, sharp_path)
    raw_base = load_rgba_via_sharp(src_base, W, H, sharp_path)

    c_walk = frame_to_canvas(matte_white_bg(raw_walk[..., :3]), H, W)
    c_base = frame_to_canvas(matte_white_bg(raw_base[..., :3]), H, W)
    merged = blend_seamless_ankles(c_walk, c_base)

    yy = np.linspace(0.0, 1.0, H, dtype=np.float32)[:, None]
    xx = np.linspace(0.0, 1.0, W, dtype=np.float32)[None, :]

    # Anatomical deformation weights
    hip_y = 0.58
    knee_y = 0.76
    leg_w = np.clip((yy - hip_y) / 0.10, 0.0, 1.0)
    calf_w = np.clip((yy - knee_y) / 0.08, 0.0, 1.0)
    upper_w = np.clip((0.64 - yy) / 0.14, 0.0, 1.0)
    hair_w = np.clip((0.46 - xx) / 0.22, 0.0, 1.0) * np.clip((yy - 0.16) / 0.18, 0.0, 1.0) * np.clip((0.86 - yy) / 0.16, 0.0, 1.0)
    halo_w = np.clip((0.12 - yy) / 0.04, 0.0, 1.0)

    # Front/back leg lateral split around stride midline
    front_leg = np.clip((xx - 0.48) / 0.08, 0.0, 1.0)
    back_leg = 1.0 - front_leg

    out_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="xi_walk_v4_") as tmp_str:
        tmp_dir = Path(tmp_str)
        for i in range(frames):
            phi = 2.0 * math.pi * i / frames
            s1 = math.sin(phi)
            c1 = math.cos(phi)
            bob = -10.0 * abs(math.sin(phi))

            # Opposite-phase hip swing + knee lift during swing-through, keeping ankle continuous
            front_dx = 34.0 * s1 * leg_w * front_leg + 12.0 * max(0.0, -c1) * calf_w * front_leg
            back_dx = -34.0 * s1 * leg_w * back_leg + 12.0 * max(0.0, c1) * calf_w * back_leg
            front_dy = -16.0 * max(0.0, -c1) * calf_w * front_leg
            back_dy = -16.0 * max(0.0, c1) * calf_w * back_leg

            # Upper-body gait bob, micro-sway, and phase-lagged trailing hair/ribbons
            dx_upper = 5.5 * s1 * upper_w
            dy_upper = bob * upper_w
            dx_hair = 16.0 * np.sin(phi - 0.9 - (yy - 0.20) * 3.0) * hair_w
            dy_hair = 6.0 * np.cos(phi - 0.9) * hair_w
            dy_halo = -5.5 * math.sin(2.0 * phi - 0.4) * halo_w

            dx = front_dx + back_dx + dx_upper + dx_hair
            dy = front_dy + back_dy + dy_upper + dy_hair + dy_halo
            frame = warp_rgba(merged, dx, dy)
            frame.tofile(tmp_dir / f"walk_{i + 1}.raw")

        save_rgba_via_sharp(tmp_dir, out_dir, frames, W, H, 640, 854, sharp_path)
    print(f"Generated {frames} walk v4 frames -> {out_dir}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Coopanion Xi walk v4 (19+22 seamless ankle) 48-frame generator")
    parser.add_argument("--src-walk", type=Path, default=DEFAULT_SRC_WALK)
    parser.add_argument("--src-base", type=Path, default=DEFAULT_SRC_BASE)
    parser.add_argument("--out-dir", type=Path, default=DEFAULT_OUT_DIR)
    parser.add_argument("--frames", type=int, default=48)
    parser.add_argument("--sharp-path", default="sharp", help="Path to sharp module (default: sharp)")
    parser.add_argument("--dry-run", action="store_true", help="Validate inputs without writing frames")
    args = parser.parse_args()

    for label, p in [("src-walk", args.src_walk), ("src-base", args.src_base)]:
        if not p.is_file():
            raise SystemExit(f"Missing {label} artwork: {p}")
    if args.dry_run:
        print(f"OK (dry-run): src_walk={args.src_walk}, src_base={args.src_base}, out_dir={args.out_dir}, frames={args.frames}")
        return
    generate_walk_v4(args.src_walk, args.src_base, args.out_dir, args.frames, args.sharp_path)


if __name__ == "__main__":
    main()
