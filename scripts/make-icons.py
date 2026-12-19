# Renders the PNG fallbacks of web/favicon.svg (same geometry) with Pillow.
from PIL import Image, ImageDraw

def render(size, path):
    s = size / 32
    big = Image.new("RGBA", (size * 4, size * 4), (0, 0, 0, 0))
    d = ImageDraw.Draw(big)
    k = 4 * s
    d.rounded_rectangle([0, 0, 32 * k - 1, 32 * k - 1], radius=6 * k, fill=(15, 76, 92, 255))
    bars = [(7, 18, (242, 201, 76, 255)), (12.5, 18, (255, 255, 255, 115)), (18, 18, (242, 201, 76, 255)), (23.5, 12, (255, 255, 255, 115))]
    for y, w, col in bars:
        layer = Image.new("RGBA", big.size, (0, 0, 0, 0))
        ImageDraw.Draw(layer).rounded_rectangle([7 * k, y * k, (7 + w) * k, (y + 3) * k], radius=1 * k, fill=col)
        big = Image.alpha_composite(big, layer)
    big.resize((size, size), Image.LANCZOS).save(path)

render(32, "web/favicon.png")
render(180, "web/apple-touch-icon.png")
