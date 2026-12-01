#!/usr/bin/env python3
"""Builds catalog/visual/symbol-patches-en.json: for Pokémon cards whose
artwork is reprinted in other sets (Jungle/Fossil vs Base Set 2 / Legendary
Collection, ...), a small grayscale patch of the area right of the
length/weight strip where the set symbol is printed. Reprints share the
artwork and background, so the patch differs exactly by the set symbol.

Groups that contain a Base Set (base1) card are skipped: Base Set prints no
symbol there and on real photos the comparison was not reliable (4 of 5
Base Set photos matched a reprint better). Measured on 6 real photos of
Jungle/Fossil cards with reprints: 6/6 correct, margin 0.10-0.24.

Usage: python3 tools/build-symbol-patches.py IMAGE_DIR
IMAGE_DIR holds TCGdex high.webp images named en_<setId>-<number>.webp; any
missing image is downloaded. Must match symbolPatch() in src/trainer-symbol.mjs.
"""
import sys, os, json, glob, urllib.request
from collections import defaultdict
import numpy as np
from PIL import Image

REGION = (0.86, 0.985, 0.525, 0.61)
PW, PH = 25, 17

def patch(path):
    a = np.asarray(Image.open(path).convert("L").resize((744, 1039), Image.BILINEAR)).astype(float)
    H, W = a.shape
    c = a[int(H * REGION[2]):int(H * REGION[3]), int(W * REGION[0]):int(W * REGION[1])]
    p = np.asarray(Image.fromarray(c.astype("uint8")).resize((PW, PH), Image.BOX)).astype(float)
    p -= p.mean(); n = np.linalg.norm(p)
    return p / n if n else None

def main(folder):
    vis = json.load(open("catalog/visual/en.json"))
    groups = defaultdict(list)
    for r in vis["records"]: groups[r["artGroup"]].append(r["recordId"])
    recs = {}
    for f in glob.glob("catalog/cards/en/*.json"):
        for r in json.load(open(f)): recs[r["recordId"]] = r
    out = {}
    for members in groups.values():
        pokemon = [m for m in members if m in recs]
        sets = {recs[m]["set"]["setId"] for m in pokemon}
        if len(sets) < 2 or "base1" in sets: continue
        for m in pokemon:
            file = os.path.join(folder, m.replace(":", "_") + ".webp")
            if not os.path.exists(file):
                url = recs[m]["images"].get("highUrl")
                if not url: continue
                urllib.request.urlretrieve(url, file)
            p = patch(file)
            if p is not None: out[m] = [int(round(x * 1000)) for x in p.flatten()]
    json.dump({"region": REGION, "width": PW, "height": PH, "scale": 1000,
               "source": "TCGdex reference images (patches only)", "patches": out},
              open("catalog/visual/symbol-patches-en.json", "w"), separators=(",", ":"))
    print(len(out), "patches")

if __name__ == "__main__":
    main(sys.argv[1])
