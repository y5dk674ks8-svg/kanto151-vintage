#!/usr/bin/env python3
"""Builds catalog/trainer-symbols.json: one 24x24 template per Base-era set
symbol as printed in the lower right of a Trainer card's text box.

Usage: python3 tools/build-symbol-templates.py DIR
DIR holds TCGdex high.webp reference images of trainer cards named
en_<setId>-<number>.webp (3-4 per set). Requires Pillow + numpy (dev only).
The preprocessing must match extractSymbol() in src/trainer-symbol.mjs.
"""
import sys, os, json
import numpy as np
from PIL import Image
from collections import deque

REGION = (0.68, 0.87, 0.85, 0.94)  # x0, x1, y0, y1 of a 744x1039 card
N = 24
SETS = ["base2", "base3", "base4", "base5", "lc", "gym1", "gym2"]

def box_resize(a, n):
    h, w = a.shape
    out = np.zeros((n, n))
    for i in range(n):
        y0, y1 = (i * h) // n, max((i * h) // n + 1, -(-((i + 1) * h) // n))
        for j in range(n):
            x0, x1 = (j * w) // n, max((j * w) // n + 1, -(-((j + 1) * w) // n))
            out[i, j] = a[y0:y1, x0:x1].mean()
    return out

def extract(v, dark=0.6):
    """v: 2-D array of max(R,G,B) in 0..255 for a 744x1039 card."""
    H, W = v.shape
    r = v[int(H * REGION[2]):int(H * REGION[3]), int(W * REGION[0]):int(W * REGION[1])].astype(float)
    ref = np.median(r)
    d = r < ref * dark
    dd = d.copy()
    for s in range(1, 4):
        dd[s:, :] |= d[:-s, :]; dd[:-s, :] |= d[s:, :]; dd[:, s:] |= d[:, :-s]; dd[:, :-s] |= d[:, s:]
    h, w = d.shape
    seen = np.zeros_like(dd); best = None
    for y in range(h):
        for x in range(w):
            if not dd[y, x] or seen[y, x]: continue
            q = deque([(y, x)]); seen[y, x] = True; ys = []; xs = []
            while q:
                cy, cx = q.popleft(); ys.append(cy); xs.append(cx)
                for ny, nx in ((cy + 1, cx), (cy - 1, cx), (cy, cx + 1), (cy, cx - 1)):
                    if 0 <= ny < h and 0 <= nx < w and dd[ny, nx] and not seen[ny, nx]:
                        seen[ny, nx] = True; q.append((ny, nx))
            y0, y1, x0, x1 = min(ys), max(ys) + 1, min(xs), max(xs) + 1
            if y1 >= h - 1 or y0 <= 1 or x1 - x0 > w * 0.8: continue
            area = int(d[y0:y1, x0:x1].sum())
            if area < 25: continue
            if best is None or area > best[0]: best = (area, y0, y1, x0, x1)
    if best is None: return None
    _, y0, y1, x0, x1 = best
    c = np.clip((ref - r[y0:y1, x0:x1]) / ref, 0, 1)
    t = box_resize(c, N); t -= t.mean(); n = np.linalg.norm(t)
    return t / n if n else None

def main(folder):
    groups = {}
    for f in sorted(os.listdir(folder)):
        sid = f[3:].split("-")[0]
        if sid not in SETS: continue
        im = Image.open(os.path.join(folder, f)).convert("RGB").resize((744, 1039), Image.BILINEAR)
        t = extract(np.asarray(im).max(2))
        if t is not None: groups.setdefault(sid, []).append(t)
    templates = {}
    for sid, ts in groups.items():
        m = sum(ts); m = m / np.linalg.norm(m)
        templates[sid] = {"count": len(ts), "values": [int(round(x * 1000)) for x in m.flatten()]}
    out = {"size": N, "region": REGION, "scale": 1000, "source": "TCGdex trainer reference images (templates only)", "templates": templates}
    json.dump(out, open("catalog/trainer-symbols.json", "w"))
    print({k: v["count"] for k, v in templates.items()})

if __name__ == "__main__":
    main(sys.argv[1])
