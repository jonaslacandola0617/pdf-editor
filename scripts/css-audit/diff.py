#!/usr/bin/env python3
"""Compare a screenshot directory against a baseline, ignoring pixels that are unstable.

usage: diff.py CANDIDATE_DIR BASELINE_DIR [BASELINE_DIR_2]

Pass two captures of the SAME baseline build as BASELINE_DIR and BASELINE_DIR_2: pixels that differ
between them are treated as noise (scroll races, sub-pixel text) and ignored. Needs Pillow.
Exit code 1 if anything differs.
"""
import os
import sys

from PIL import Image, ImageChops

if len(sys.argv) < 3:
    sys.exit(__doc__)
cand, base1 = sys.argv[1], sys.argv[2]
base2 = sys.argv[3] if len(sys.argv) > 3 else None
threshold = lambda v: 255 if v > 10 else 0
names = sorted(n for n in os.listdir(base1) if n.endswith('.png'))
bad = []
for name in names:
    if not os.path.exists(f'{cand}/{name}'):
        bad.append((name, 'MISSING'))
        continue
    x = Image.open(f'{cand}/{name}').convert('RGB')
    y = Image.open(f'{base1}/{name}').convert('RGB')
    if x.size != y.size:
        bad.append((name, 'SIZE'))
        continue
    diff = ImageChops.difference(x, y).convert('L').point(threshold)
    if base2 and os.path.exists(f'{base2}/{name}'):
        z = Image.open(f'{base2}/{name}').convert('RGB')
        diff = ImageChops.subtract(diff, ImageChops.difference(y, z).convert('L').point(threshold))
    box = diff.getbbox()
    if box:
        pixels = sum(1 for v in diff.getdata() if v)
        bad.append((name, f'{pixels} px ({100 * pixels / (x.size[0] * x.size[1]):.2f}%) bbox={box}'))
print(f'{len(names)} images, {len(bad)} differ')
for name, detail in bad:
    print(' ', name, detail)
sys.exit(1 if bad else 0)
