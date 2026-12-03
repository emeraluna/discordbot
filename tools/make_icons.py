"""Generates icons/icon{16,48,128}.png (purple rounded square + white magnifier). No dependencies."""
import math, os, struct, zlib

def png(path, size, px):
    raw = b''.join(b'\x00' + bytes(px[y * size * 4:(y + 1) * size * 4]) for y in range(size))
    chunk = lambda t, d: struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
    with open(path, 'wb') as f:
        f.write(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0))
                + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b''))

def cov(f, x, y, ss=4):
    return sum(f(x + (i + .5) / ss, y + (j + .5) / ss) for i in range(ss) for j in range(ss)) / ss / ss

def icon(n):
    s = n / 128
    def bg(x, y):  # rounded square
        r, m = 28 * s, 4 * s
        cx, cy = min(max(x, m + r), n - m - r), min(max(y, m + r), n - m - r)
        return (x - cx) ** 2 + (y - cy) ** 2 <= r * r
    def glass(x, y):
        cx, cy, R, w = 54 * s, 54 * s, 26 * s, 10 * s
        d = math.hypot(x - cx, y - cy)
        if abs(d - R) <= w / 2: return True
        # handle: segment from ring edge toward bottom-right
        ax, ay, bx, by = cx + R * .72, cy + R * .72, 100 * s, 100 * s
        t = max(0, min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2)))
        return math.hypot(x - (ax + t * (bx - ax)), y - (ay + t * (by - ay))) <= w * .65
    px = []
    for y in range(n):
        for x in range(n):
            a, g = cov(bg, x, y), cov(glass, x, y)
            r, gg, b = [round(c * (1 - g) + 255 * g) for c in (88, 101, 242)]
            px += [r, gg, b, round(255 * a)]
    return px

out = os.path.join(os.path.dirname(__file__), '..', 'icons')
os.makedirs(out, exist_ok=True)
for n in (16, 48, 128):
    png(os.path.join(out, f'icon{n}.png'), n, icon(n))
print('ok')
