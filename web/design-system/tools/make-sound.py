"""Letter the rain on the sample manga page, for the companion prototype.

Run from web/design-system: python3 tools/make-sound.py
Reads art/pages/manga-1.webp, writes art/pages/manga-rain.webp. Panel boxes do not change.
"""
from PIL import Image, ImageDraw, ImageFont

page = Image.open("art/pages/manga-1.webp").convert("RGB")
face = ImageFont.truetype("/usr/share/fonts/opentype/ipafont-gothic/ipag.ttf", 118)


def letter(text, weight, turn=0):
    sheet = Image.new("RGBA", (220, 220))
    ImageDraw.Draw(sheet).text((110, 110), text, font=face, anchor="mm", fill="#111", stroke_width=weight, stroke_fill="#111")
    halo = Image.new("RGBA", sheet.size)
    ImageDraw.Draw(halo).text((110, 110), text, font=face, anchor="mm", fill="white", stroke_width=weight + 6, stroke_fill="white")
    halo.alpha_composite(sheet)
    return halo.rotate(turn, Image.BICUBIC)


# Set top to bottom: the sound, its long stroke, and the small letter that stops it dead.
for text, weight, turn, x, y in [("ザ", 5, 5, 172, 128), ("ー", 5, 86, 164, 226), ("ッ", 5, 5, 146, 318)]:
    art = letter(text, weight, turn)
    page.paste(art, (x - 110, y - 110), art)
page.save("art/pages/manga-rain.webp", quality=80, method=6)
