"""Draw markups on an image: boxes, circles, arrows, text, highlights, redactions, numbered markers.

Usage:
  python tools/annotate.py <image> --info                  # print width x height
  python tools/annotate.py <image> --grid [--out path]     # copy with a labeled 10x10 grid (fractions) to locate things
  python tools/annotate.py <image> <spec.json | -> [--out path]

Spec: a JSON list of shapes (or {"shapes": [...]}). Coordinates are fractions of the image (0-1)
by default; add "px": true to a shape (or {"px": true, "shapes": [...]}) for pixels.
  {"type": "box",       "x": .1, "y": .2, "w": .3, "h": .1, "color": "red", "label": "this"}
  {"type": "circle",    "x": .5, "y": .5, "r": .05}                          (center + radius as fraction of width)
  {"type": "ellipse",   "x": .1, "y": .2, "w": .3, "h": .1}
  {"type": "arrow",     "from": [.8, .1], "to": [.55, .45], "label": "look"}
  {"type": "line",      "from": [.1, .1], "to": [.9, .1]}
  {"type": "text",      "x": .05, "y": .9, "text": "Hello", "size": .04}      (size = fraction of image height)
  {"type": "highlight", "x": .1, "y": .2, "w": .3, "h": .05, "color": "yellow"}
  {"type": "redact",    "x": .1, "y": .2, "w": .3, "h": .05, "style": "pixelate" | "blur" | "black"}
  {"type": "marker",    "x": .3, "y": .4, "n": 1}                            (numbered circle)
  {"type": "crop",      "x": .1, "y": .1, "w": .5, "h": .5}                  (applied last)
Common: "color" (name or #hex), "width" (stroke px, default scales with image).
Prints the output path.
"""
import json
import math
import os
import sys
import time

from PIL import Image, ImageColor, ImageDraw, ImageFilter, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def font(size):
    for name in ("segoeuib.ttf", "arialbd.ttf", "DejaVuSans-Bold.ttf"):
        try:
            return ImageFont.truetype(name, max(10, int(size)))
        except OSError:
            continue
    return ImageFont.load_default()


def rgba(color, alpha=255):
    r, g, b = ImageColor.getrgb(color)[:3]
    return (r, g, b, alpha)


def main():
    args = sys.argv[1:]
    if not args:
        print(__doc__)
        sys.exit(2)
    src = args[0]
    out = None
    if "--out" in args:
        out = args[args.index("--out") + 1]
    img = Image.open(src)
    img.load()
    if "--info" in args:
        print(f"{img.width} x {img.height} ({img.mode}, {img.format})")
        return
    img = img.convert("RGBA")
    W, H = img.size
    base_w = max(2, round(min(W, H) / 200))
    out = out or os.path.join(ROOT, "scratch", f"annotated-{int(time.time())}.png")
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)

    if "--grid" in args:
        overlay = Image.new("RGBA", img.size, (0, 0, 0, 0))
        d = ImageDraw.Draw(overlay)
        f = font(max(12, H / 45))
        for i in range(1, 10):
            x, y = W * i / 10, H * i / 10
            d.line([(x, 0), (x, H)], fill=(255, 0, 255, 160), width=1)
            d.line([(0, y), (W, y)], fill=(255, 0, 255, 160), width=1)
            for tx, ty in ((x + 3, 3), (3, y + 3)):
                d.text((tx, ty), f".{i}", font=f, fill=(255, 255, 255, 255), stroke_width=2, stroke_fill=(0, 0, 0, 255))
        Image.alpha_composite(img, overlay).convert("RGB").save(out)
        print(out)
        return

    spec_arg = args[1] if len(args) > 1 and not args[1].startswith("--") else "-"
    spec = json.load(sys.stdin if spec_arg == "-" else open(spec_arg, encoding="utf-8"))
    global_px = isinstance(spec, dict) and spec.get("px", False)
    shapes = spec["shapes"] if isinstance(spec, dict) else spec

    crop = None
    for s in shapes:
        px = s.get("px", global_px)
        X = (lambda v: v) if px else (lambda v: v * W)
        Y = (lambda v: v) if px else (lambda v: v * H)
        color = s.get("color", "red")
        width = int(s.get("width", base_w))
        t = s["type"]
        overlay = Image.new("RGBA", img.size, (0, 0, 0, 0))
        d = ImageDraw.Draw(overlay)

        def label(text, x, y, anchor="ls"):
            f = font(s.get("size", 0.035) * H if not px else s.get("size", H * 0.035))
            bbox = d.textbbox((x, y), text, font=f, anchor=anchor)
            pad = max(3, width)
            d.rectangle([bbox[0] - pad, bbox[1] - pad, bbox[2] + pad, bbox[3] + pad], fill=rgba(color, 230))
            d.text((x, y), text, font=f, anchor=anchor, fill="white")

        if t in ("box", "highlight", "ellipse", "redact", "crop"):
            x0, y0 = X(s["x"]), Y(s["y"])
            x1, y1 = x0 + X(s["w"]), y0 + Y(s["h"])
            if t == "box":
                d.rectangle([x0, y0, x1, y1], outline=rgba(color), width=width)
            elif t == "ellipse":
                d.ellipse([x0, y0, x1, y1], outline=rgba(color), width=width)
            elif t == "highlight":
                d.rectangle([x0, y0, x1, y1], fill=rgba(s.get("color", "yellow"), 90))
            elif t == "redact":
                box = tuple(int(v) for v in (x0, y0, x1, y1))
                region = img.crop(box)
                style = s.get("style", "pixelate")
                if style == "black":
                    region = Image.new("RGBA", region.size, (0, 0, 0, 255))
                elif style == "blur":
                    region = region.filter(ImageFilter.GaussianBlur(max(8, region.width / 15)))
                else:
                    small = region.resize((max(1, region.width // 16), max(1, region.height // 16)), Image.NEAREST)
                    region = small.resize(region.size, Image.NEAREST)
                img.paste(region, box[:2])
            elif t == "crop":
                crop = tuple(int(v) for v in (x0, y0, x1, y1))
            if s.get("label") and t != "crop":
                label(s["label"], x0, y0 - width * 2)
        elif t == "circle":
            cx, cy, r = X(s["x"]), Y(s["y"]), (s["r"] if px else s["r"] * W)
            d.ellipse([cx - r, cy - r, cx + r, cy + r], outline=rgba(color), width=width)
            if s.get("label"):
                label(s["label"], cx - r, cy - r - width * 2)
        elif t in ("arrow", "line"):
            (fx, fy), (tx, ty) = s["from"], s["to"]
            fx, fy, tx, ty = X(fx), Y(fy), X(tx), Y(ty)
            d.line([(fx, fy), (tx, ty)], fill=rgba(color), width=width)
            if t == "arrow":
                ang = math.atan2(ty - fy, tx - fx)
                head = width * 5
                for side in (-0.45, 0.45):
                    d.line([(tx, ty), (tx - head * math.cos(ang + side), ty - head * math.sin(ang + side))], fill=rgba(color), width=width)
                d.polygon([(tx, ty),
                           (tx - head * math.cos(ang - 0.4), ty - head * math.sin(ang - 0.4)),
                           (tx - head * math.cos(ang + 0.4), ty - head * math.sin(ang + 0.4))], fill=rgba(color))
            if s.get("label"):
                label(s["label"], fx, fy, anchor="mm")
        elif t == "text":
            label(s["text"], X(s["x"]), Y(s["y"]))
        elif t == "marker":
            cx, cy = X(s["x"]), Y(s["y"])
            r = s.get("r", min(W, H) * 0.025) if px else s.get("r", 0.025) * min(W, H)
            d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=rgba(color), outline=(255, 255, 255, 255), width=max(2, width // 2))
            d.text((cx, cy), str(s.get("n", "")), font=font(r * 1.2), anchor="mm", fill="white")
        else:
            print(f"warning: unknown shape type {t!r}", file=sys.stderr)
        img = Image.alpha_composite(img, overlay)

    if crop:
        img = img.crop(crop)
    img.convert("RGB").save(out)
    print(out)


if __name__ == "__main__":
    main()
