from io import BytesIO
from pathlib import Path

from PIL import Image, ImageDraw
from resvg_py import svg_to_bytes

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "extension" / "icons"


def main():
    svg = (ROOT / "branding" / "capster.svg").read_text(encoding="utf-8")
    with Image.open(BytesIO(svg_to_bytes(svg_string=svg))) as image:
        logo = image.convert("RGBA")
    OUTPUT.mkdir(parents=True, exist_ok=True)
    for state, stroke in (("on", "#30d990"), ("off", "#ff5966")):
        for size in (16, 32, 48, 128):
            tile = logo.copy()
            border = max(16, round(1.35 * tile.width / size))
            ImageDraw.Draw(tile).rounded_rectangle(
                (0, 0, tile.width - 1, tile.height - 1),
                radius=114,
                outline=stroke,
                width=border,
            )
            icon = tile.resize((size, size), Image.Resampling.LANCZOS)
            icon.save(OUTPUT / f"{state}-{size}.png")


if __name__ == "__main__":
    main()
