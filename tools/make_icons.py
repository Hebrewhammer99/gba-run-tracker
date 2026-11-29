"""Generate the PWA icons (no dependencies). python tools/make_icons.py"""
import struct
import zlib
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "icons"
BG = (17, 19, 24)
BODY = (108, 92, 231)
SCREEN = (151, 196, 89)
DARK = (40, 44, 52)


def png(path: Path, size: int, pixel) -> None:
    rows = bytearray()
    for y in range(size):
        rows.append(0)
        for x in range(size):
            rows.extend(pixel(x / size, y / size))
    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    data = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0))
    data += chunk(b"IDAT", zlib.compress(bytes(rows), 9)) + chunk(b"IEND", b"")
    path.write_bytes(data)


def rounded(x, y, x0, y0, x1, y1, r):
    if not (x0 <= x <= x1 and y0 <= y <= y1):
        return False
    cx = min(max(x, x0 + r), x1 - r)
    cy = min(max(y, y0 + r), y1 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def make_pixel(inset: float):
    # inset shrinks the artwork into the maskable safe zone.
    def m(v):
        return inset + v * (1 - 2 * inset)
    def pixel(x, y):
        if rounded(x, y, m(0.24), m(0.36), m(0.76), m(0.64), 0.02):
            return SCREEN
        if rounded(x, y, m(0.06), m(0.24), m(0.94), m(0.76), 0.12 * (1 - 2 * inset)):
            if rounded(x, y, m(0.20), m(0.32), m(0.80), m(0.68), 0.03):
                return DARK
            return BODY
        return BG
    return pixel


OUT.mkdir(exist_ok=True)
png(OUT / "icon-192.png", 192, make_pixel(0.0))
png(OUT / "icon-512.png", 512, make_pixel(0.0))
png(OUT / "icon-maskable-512.png", 512, make_pixel(0.1))
print("icons written to", OUT)
