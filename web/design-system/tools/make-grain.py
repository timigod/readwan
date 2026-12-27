"""Write grain.png, the paper texture tile. A still image: a live noise filter costs frames on phones."""
import random
from PIL import Image

N, LEVELS = 192, 6
random.seed(7)
raw = [[random.random() for _ in range(N)] for _ in range(N)]
tile = Image.new("P", (N, N))
tile.putpalette([82, 66, 42] * LEVELS)
for y in range(N):
    for x in range(N):
        # Average along a short diagonal, wrapping at the edges, for a faint fibre.
        fibre = sum(raw[(y + k) % N][(x + 2 * k) % N] for k in range(3)) / 3
        tile.putpixel((x, y), max(0, min(LEVELS - 1, int((fibre - 0.42) * 14))))
tile.save("grain.png", transparency=bytes(i * 2 for i in range(LEVELS)), optimize=True)
