"""A 'scanned' PDF: one page that is only a picture of text, no text layer."""
import sys
from PIL import Image, ImageDraw, ImageFont

img = Image.new("L", (1240, 1754), 255)
d = ImageDraw.Draw(img)
try:
    font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 56)
except OSError:
    font = ImageFont.load_default(size=56)
for i, line in enumerate(["Invoice number 4711", "Secure PDF test scan", "Total amount 1234 EUR"]):
    d.text((120, 200 + i * 120), line, fill=0, font=font)
img.save(sys.argv[1], "PDF", resolution=150)
