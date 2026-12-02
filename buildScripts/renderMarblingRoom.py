"""Rebuild Marbling Room with Python 3, NumPy and Pillow (WebP support).

Run with the destination directory as the sole argument. Coordinates are traced
backward through the comb and each expanding drop to find the ink at a pixel.
"""
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image

WIDTH, HEIGHT = 480, 320
SERIES = [
    ("Riverstone", "Broad drops spread out in the bath, leaving seams of paper between stones."),
    ("Pinstripe", "A fine straight rake stretches small pools of ink into narrow parallel teeth."),
    ("Herringbone", "Two opposing strokes turn each band back towards its neighbour."),
    ("Plume", "Long alternating comb strokes draw the inks into feathered spines."),
    ("Tide line", "A slow crosswise wave tips a row of closely spaced teeth."),
    ("Whorl", "A turning stylus coils pools of ink around two offset centres."),
    ("Scallop", "A scalloped stroke pushes broad arcs into the finer first rake."),
    ("Ribbon", "Wide ribbons turn through a loose diagonal S-curve."),
    ("Switchback", "A diagonal comb doubles back at regular intervals."),
    ("Rain glass", "Small elongated pools float between widely spaced vertical strokes."),
    ("Countercurrent", "Two combs travel across each other at different pitches."),
    ("Echo", "Concentric strokes ripple out across a bed of small ink drops.")
]
INKS = [
    ("Night ferry", ["#162b40", "#326779", "#89b2a1", "#e7d8b8", "#cf774d"]),
    ("Madder lake", ["#4c203c", "#aa4052", "#db7564", "#efdca6", "#424d51"]),
    ("Saffron", ["#273c40", "#769487", "#d9ad4b", "#f4dfad", "#ab513a"]),
    ("Blue hour", ["#232746", "#535583", "#99a6c4", "#f0e2d0", "#cc8b88"]),
    ("Garden wall", ["#233e3b", "#507d60", "#b3b982", "#f1d8ae", "#bf634c"])
]


def warp(x, y, series, rng):
    a, b = rng.uniform(-np.pi, np.pi, 2)
    rate = rng.uniform(.87, 1.15)
    wave = lambda t: np.sin(t * rate)
    if series == 1:
        x = x + .27 * wave(28*y+a)
    elif series == 2:
        y = y + .20 * np.arcsin(wave(22*x+a)) + .07 * wave(9*y+b)
        x = x + .22 * wave(14*y+b)
    elif series == 3:
        x = x + .40 * wave(17*y+a)
        y = y + .25 * wave(7*x+b)
    elif series == 4:
        y = y + .13 * wave(7*x+b)
        x = x + .25 * wave(34*y+a)
    elif series == 5:
        for cx, cy, strength in [(.5,.4,4.4), (1.1,.65,-4.0)]:
            dx, dy = x-cx, y-cy
            angle = strength * np.exp(-5*(dx*dx + dy*dy))
            x, y = cx+dx*np.cos(angle)-dy*np.sin(angle), cy+dx*np.sin(angle)+dy*np.cos(angle)
    elif series == 6:
        y = y + .26 * np.abs(wave(6*x+a))
        x = x + .25 * wave(24*y+b)
    elif series == 7:
        y = y + .29 * wave(4*x+a)
        x = x + .29 * wave(6*y+b)
    elif series == 8:
        y = y + .23 * np.arcsin(wave(11*x+7*y+a))
        x = x + .22 * wave(21*y+b)
    elif series == 9:
        y = y + .40 * wave(6*x+a)
        x = .8*x
    elif series == 10:
        x = x + .22 * wave(19*y+a)
        y = y - .20 * wave(17*x+b)
    elif series == 11:
        dist = np.hypot(x-.72, y-.53)
        x = x + .12 * wave(38*dist+a)
        y = y + .08 * wave(32*dist+b)
    return x, y


def sheet_tile(series, ink, pull):
    rng = np.random.default_rng(20261202 + series*100 + ink*4 + pull)
    y, x = np.indices((HEIGHT, WIDTH), dtype=np.float32) / HEIGHT
    x, y = warp(x, y, series, rng)
    x = x + .020*np.sin(23*y + 2*np.sin(8*x))
    y = y + .018*np.sin(22*x + 3*np.sin(5*y))
    # Reverse the application order. The first drop that contains a point
    # supplies its pigment. Varied inner rings model repeated drops on one spot.
    pigment = np.full(x.shape, -1, dtype=np.int8)
    for i in range(52):
        cx, cy = rng.uniform([-.25,-.25], [1.75,1.25])
        radius = rng.uniform(.095,.30) * (.8 if series in (1,9,11) else 1)
        dx, dy = x-cx, y-cy
        square = dx*dx + dy*dy
        inside = (square < radius*radius) & (pigment < 0)
        color = int(rng.integers(5))
        pigment[inside] = color
        if i % 4 != 0:
            middle = inside & (square < (.85*radius)**2)
            pigment[middle] = (color + 2) % 5
            pigment[middle & (square < (.77*radius)**2)] = (color + 1) % 5
        factor = np.sqrt(np.maximum(0, 1-radius*radius/np.maximum(square, 1.e-9)))
        x, y = cx+dx*factor, cy+dy*factor
    rgb = np.array([tuple(bytes.fromhex(c[1:])) for c in INKS[ink][1]], dtype=np.float32)
    paper = rgb[np.where(pigment < 0, 3, pigment)]
    grain = rng.normal(0, 1.4, (HEIGHT, WIDTH, 1))
    return Image.fromarray(np.clip(paper+grain,0,255).astype(np.uint8))


def render(destination):
    destination.mkdir(parents=True, exist_ok=True)
    records = []
    for s, (name, note) in enumerate(SERIES):
        atlas = Image.new("RGB", (180*5, 120*4))
        filename = f"sheet-{s+1:02}.webp"
        for row in range(4):
            for col, (ink, colors) in enumerate(INKS):
                number = row*60 + ((col-s) % 5)*12 + s + 1
                paper = sheet_tile(s, col, row)
                paper.save(destination/f"paper-{number:03}.webp", quality=83, method=5)
                atlas.paste(paper.resize((180,120), Image.Resampling.LANCZOS), (col*180,row*120))
                records.append(dict(id=number, series=name, ink=ink, colors=colors,
                                    pull=row+1, note=note, sheet=filename, column=col, row=row))
        atlas.save(destination/filename, quality=82, method=5)
        print(filename, flush=True)
    (destination/"catalog.json").write_text(json.dumps(sorted(records,key=lambda item:item["id"]),
                                                       separators=(",",":"))+"\n")


if __name__ == "__main__":
    render(Path(sys.argv[1]))
