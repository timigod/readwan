"""Lay out the sample manga and comic pages from the illustrations in art/src.

Run from web/design-system: python3 tools/make-pages.py
Writes art/pages/*.webp and art/pages/panels.js (panel boxes as page fractions, in reading order).
"""
import json
from PIL import Image, ImageChops, ImageDraw, ImageEnhance, ImageFilter, ImageOps

W, H = 1000, 1500
SRC = {n: Image.open(f"art/src/{n}.webp").convert("RGB") for n in ("harbour", "orbit")}


def screentone(im):
    """Colour art to manga ink: solid blacks, drawn edges, and a 45 degree dot tone for the greys."""
    scale = 2
    grey = ImageOps.autocontrast(ImageOps.grayscale(im), cutoff=2).resize((im.width * scale, im.height * scale), Image.LANCZOS)
    grey = ImageEnhance.Contrast(grey).enhance(1.25)
    cell = 10
    tile = Image.new("L", (cell, cell))
    for y in range(cell):
        for x in range(cell):
            dx, dy = (x + 0.5) / cell, (y + 0.5) / cell
            d = min(((dx - cx) ** 2 + (dy - cy) ** 2) ** 0.5 for cx, cy in ((0, 0), (1, 0), (0, 1), (1, 1), (0.5, 0.5)))
            tile.putpixel((x, y), int(max(0, 235 - d * 400)))
    screen = Image.new("L", grey.size)
    for y in range(0, grey.height, cell):
        for x in range(0, grey.width, cell):
            screen.paste(tile, (x, y))
    dots = ImageChops.subtract(grey, screen, scale=1, offset=0).point(lambda v: 255 if v > 28 else 0)
    soft = grey.filter(ImageFilter.GaussianBlur(9))
    lines = ImageChops.subtract(soft, grey).point(lambda v: 0 if v > 16 else 255)
    mid = Image.blend(dots, grey, 0.35)
    return ImageChops.darker(mid, lines).resize(im.size, Image.LANCZOS).convert("RGB")


def page(name, src, panels, ink=False, rtl=False):
    sheet = Image.new("RGB", (W, H), "white")
    draw = ImageDraw.Draw(sheet)
    boxes = []
    for (x, y, w, h), (cx, cy, cw) in panels:
        ch = cw * h / w
        art = SRC[src]
        left = min(max(0, cx - cw / 2), art.width - cw)
        top = min(max(0, cy - ch / 2), art.height - ch)
        assert left >= 0 and top >= 0, (name, cx, cy, cw, ch)
        crop = art.crop((int(left), int(top), int(left + cw), int(top + ch))).resize((w, h), Image.LANCZOS)
        sheet.paste(screentone(crop) if ink else crop, (x, y))
        draw.rectangle((x, y, x + w - 1, y + h - 1), outline="#111", width=5)
        boxes.append([round(x / W, 4), round(y / H, 4), round(w / W, 4), round(h / H, 4)])
    sheet.save(f"art/pages/{name}.webp", quality=80, method=6)
    return boxes


# (panel box on the page), (centre x, centre y, width of the crop in the source). Reading order.
out = {
    "manga-1": page("manga-1", "harbour", [
        ((50, 50, 900, 430), (560, 640, 1000)),
        ((510, 505, 440, 470), (420, 770, 420)),
        ((50, 505, 435, 470), (790, 640, 330)),
        ((600, 1000, 350, 450), (765, 1230, 330)),
        ((50, 1000, 525, 450), (330, 1340, 640)),
    ], ink=True),
    "manga-2": page("manga-2", "harbour", [
        ((500, 50, 450, 860), (400, 1000, 560)),
        ((50, 50, 425, 400), (870, 850, 300)),
        ((50, 475, 425, 435), (440, 760, 230)),
        ((50, 935, 900, 515), (560, 1120, 1010)),
    ], ink=True),
    "comic-1": page("comic-1", "orbit", [
        ((50, 50, 900, 440), (512, 560, 1010)),
        ((50, 515, 290, 400), (105, 850, 200)),
        ((365, 515, 585, 400), (590, 960, 480)),
        ((50, 940, 440, 510), (800, 1110, 330)),
        ((515, 940, 435, 510), (560, 1180, 660)),
    ]),
    "comic-2": page("comic-2", "orbit", [
        ((50, 50, 435, 520), (880, 1000, 280)),
        ((510, 50, 440, 520), (570, 970, 300)),
        ((50, 595, 900, 855), (520, 1000, 1010)),
    ]),
}
with open("art/pages/panels.js", "w") as f:
    f.write("// Written by tools/make-pages.py: [x, y, w, h] as page fractions, in reading order.\n")
    f.write("window.PANELS = " + json.dumps(out) + "\n")


# The webtoon episode: the drawn strip, then tighter shots from it with long pauses between.
strip = Image.open("art/src/laundry.webp").convert("RGB")
strip.save("art/pages/webtoon-1.webp", quality=82, method=6)
tall = Image.new("RGB", (724, 2600), "white")
for y, (l, t, r, b), box in (
    (120, (180, 0, 420, 170), (0, 0, 724, 513)),
    (860, (250, 790, 530, 1090), (60, 0, 604, 647)),
    (1690, (300, 1500, 724, 2030), (0, 0, 724, 905)),
):
    tall.paste(strip.crop((l, t, r, b)).resize((box[2], box[3]), Image.LANCZOS), (box[0], y))
tall.save("art/pages/webtoon-2.webp", quality=80, method=6)
