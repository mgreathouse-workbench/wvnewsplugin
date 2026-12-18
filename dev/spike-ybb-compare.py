"""Pixel comparison for dev/spike-ybb.jsx.

For each variant and liner page, compares the page as laid out (one threaded
story through the joined document) with the page after the thread is cut and
after the split back into its own file. Writes a side-by-side crop of every
region that changed.

    python3 dev/spike-ybb-compare.py <spike dir>/out
"""
import json
import sys
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw

THRESHOLD = 48  # per-channel difference that counts as a changed pixel


def regions(diff_mask, gap=12):
    """Bounding boxes of changed areas, merging boxes closer than `gap` px."""
    w, h = diff_mask.size
    px = diff_mask.load()
    rows = {}
    for y in range(h):
        xs = [x for x in range(w) if px[x, y]]
        if xs:
            rows[y] = (min(xs), max(xs))
    boxes = []
    for y in sorted(rows):
        x0, x1 = rows[y]
        for b in boxes:
            if y - b[3] <= gap and x0 <= b[2] + gap and x1 >= b[0] - gap:
                b[0], b[2], b[3] = min(b[0], x0), max(b[2], x1), y
                break
        else:
            boxes.append([x0, y, x1, y])
    return boxes


def compare(a_path, b_path, out_prefix):
    a = Image.open(a_path).convert('RGB')
    b = Image.open(b_path).convert('RGB')
    if a.size != b.size:
        return {'sizeDiffers': [a.size, b.size]}
    diff = ImageChops.difference(a, b)
    mask = diff.point(lambda v: 255 if v > THRESHOLD else 0).convert('L')
    changed = sum(1 for v in mask.getdata() if v)
    out = {'changedPixels': changed, 'regions': []}
    if not changed:
        return out
    for i, (x0, y0, x1, y1) in enumerate(regions(mask)):
        pad = 24
        box = (max(0, x0 - pad), max(0, y0 - pad), min(a.width, x1 + pad), min(a.height, y1 + pad))
        out['regions'].append({'box': box})
        ca, cb = a.crop(box), b.crop(box)
        scale = 3
        ca = ca.resize((ca.width * scale, ca.height * scale), Image.NEAREST)
        cb = cb.resize((cb.width * scale, cb.height * scale), Image.NEAREST)
        sheet = Image.new('RGB', (ca.width * 2 + 30, ca.height + 28), 'white')
        sheet.paste(ca, (0, 28))
        sheet.paste(cb, (ca.width + 30, 28))
        d = ImageDraw.Draw(sheet)
        d.text((4, 6), 'laid out (one story)', fill='black')
        d.text((ca.width + 34, 6), 'after', fill='black')
        sheet.save(f'{out_prefix}-{i}.png')
    return out


def main(out_dir):
    out = Path(out_dir)
    png = out / 'png'
    report = json.loads((out / 'report.json').read_text())
    summary = {}
    for name in report['variants']:
        summary[name] = {}
        for f in ['A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'A10', 'A11']:
            before = png / f'{name}-before-{f}.png'
            row = {}
            for stage in ('cut', 'split'):
                after = png / f'{name}-{stage}-{f}.png'
                if before.exists() and after.exists():
                    row[stage] = compare(before, after, str(png / f'diff-{name}-{stage}-{f}'))
            summary[name][f] = row
    (out / 'pixels.json').write_text(json.dumps(summary, indent=1))
    for name, pages in summary.items():
        print(name)
        for f, row in pages.items():
            bits = []
            for stage, res in row.items():
                bits.append(f"{stage}: {res.get('changedPixels', res)} px in {len(res.get('regions', []))} region(s) {[r['box'] for r in res.get('regions', [])]}")
            print(f'  {f:4} ' + ' | '.join(bits))


if __name__ == '__main__':
    main(sys.argv[1])
