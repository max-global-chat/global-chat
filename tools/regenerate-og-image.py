#!/usr/bin/env python3
"""Regenerate og-image.jpg (1200x630) for the Global Chat share preview.

Style:
  - background #075E55, two decorative #128C7F circles (top-right, bottom-left)
  - the group name, large, white, Liberation Sans Bold
  - subtitle, two lines, white, Liberation Sans Bold:
        "Join the <name> group —"
        "open in your browser, no account needed."

The preview shows ONLY the group: its picture and its name. The app's
own "G" logo is NEVER drawn here (user decision, 2 Dec 2026) — not as
the hero, not as a badge.

Two layouts:
  * No custom group logo (--logo omitted): no picture at all; the group
    name is centred higher (y=290) with the subtitle below it.
  * Custom group logo (--logo <file>): the group's picture is centred in
    the hero slot (cropped to a circle, like the app header avatar).
    The group picture is NEVER upscaled: it is shown at min(native, 220)
    px, so a small logo stays small and crisp instead of becoming a
    blurry giant.

Usage:
  python3 regenerate-og-image.py --name "X" [--logo /path/to/logo.png] [--out og-image.jpg]

Prints "SHA256 <hex> BYTES <n>" for the written file on success.
"""
import argparse
import hashlib
import os
import sys

from PIL import Image, ImageDraw, ImageFont

W, H = 1200, 630
BG = (7, 94, 85)        # #075E55
TEAL = (18, 140, 127)   # #128C7F
WHITE = (255, 255, 255)

FONT_CANDIDATES = [
    '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
]

# Calibrated against the published image (see the module docstring):
#   hero slot centre (600,172); name size 190; subtitle size 38.
#   With a logo the name sits at y=370 (subtitle 441/486); without one
#   the name is the hero and sits higher at y=290 (subtitle 430/475).
CIRCLE_CX, CIRCLE_CY = 600, 172
NAME_SIZE = 190
NAME_MAX_W = 1080
NAME_MIN_SIZE = 60
NAME_Y_WITH_LOGO = 370
NAME_Y_NO_LOGO = 290
SUB_SIZE = 38
SUB_LINE1_Y_WITH_LOGO = 441
SUB_LINE2_Y_WITH_LOGO = 486
SUB_LINE1_Y_NO_LOGO = 430
SUB_LINE2_Y_NO_LOGO = 475
SUB_MAX_W = 1080

LOGO_MAX_D = 220      # biggest the group picture is ever shown


def load_font(size):
    for path in FONT_CANDIDATES:
        if os.path.exists(path):
            return ImageFont.truetype(path, size)
    raise SystemExit('no bold sans font found (looked for Liberation/DejaVu Sans Bold)')


def fit_font(draw, text, start_size, max_width, min_size):
    """Largest bold size at which `text` fits in `max_width` px."""
    size = start_size
    while size > min_size:
        font = load_font(size)
        if draw.textlength(text, font=font) <= max_width:
            return font
        size -= 5
    return load_font(min_size)


def circle_crop(im, diameter):
    """Centre-crop `im` to a square, resize DOWN to `diameter` (never up),
    and mask it to a circle. Returns (RGBA circle, diameter used)."""
    im = im.convert('RGBA')
    side = min(im.width, im.height)
    left = (im.width - side) // 2
    top = (im.height - side) // 2
    im = im.crop((left, top, left + side, top + side))
    # Never upscale: a small logo stays small and crisp.
    d = min(side, diameter)
    if d != side:
        im = im.resize((d, d), Image.LANCZOS)
    # If the source had transparency, flatten onto white first so the
    # circle reads as a picture, not a ghost.
    bg = Image.new('RGBA', (d, d), (255, 255, 255, 255))
    bg.alpha_composite(im)
    mask = Image.new('L', (d, d), 0)
    ImageDraw.Draw(mask).ellipse([0, 0, d - 1, d - 1], fill=255)
    out = Image.new('RGBA', (d, d), (0, 0, 0, 0))
    out.paste(bg, (0, 0), mask)
    return out, d


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--name', required=True, help='current group name')
    ap.add_argument('--logo', default=None, help='path to the group logo image (optional)')
    ap.add_argument('--out', default=None, help='output JPEG path (default: og-image.jpg next to index.html)')
    args = ap.parse_args()

    name = ' '.join((args.name or '').split()) or 'Global Chat'
    if len(name) > 60:
        name = name[:57].rstrip() + '…'

    here = os.path.dirname(os.path.abspath(__file__))
    out = args.out or os.path.join(os.path.dirname(here), 'og-image.jpg')

    img = Image.new('RGB', (W, H), BG)
    d = ImageDraw.Draw(img)
    # Decorative circles, same positions as the published image.
    d.ellipse([1300 - 430, 0 - 430, 1300 + 430, 0 + 430], fill=TEAL)
    d.ellipse([0 - 340, 800 - 340, 0 + 340, 800 + 340], fill=TEAL)

    if args.logo:
        # The group picture, centred in the hero slot, with a white ring.
        # No app logo anywhere: the preview is the group's picture alone.
        logo_img, d_used = circle_crop(Image.open(args.logo), LOGO_MAX_D)
        ring_r = d_used // 2 + 5
        d.ellipse([CIRCLE_CX - ring_r, CIRCLE_CY - ring_r,
                   CIRCLE_CX + ring_r, CIRCLE_CY + ring_r], fill=WHITE)
        img.paste(logo_img, (CIRCLE_CX - d_used // 2, CIRCLE_CY - d_used // 2), logo_img)
        name_y, sub1_y, sub2_y = NAME_Y_WITH_LOGO, SUB_LINE1_Y_WITH_LOGO, SUB_LINE2_Y_WITH_LOGO
    else:
        # No custom logo: no picture at all — the name is the hero,
        # centred higher, with the subtitle below it.
        name_y, sub1_y, sub2_y = NAME_Y_NO_LOGO, SUB_LINE1_Y_NO_LOGO, SUB_LINE2_Y_NO_LOGO

    # Group name, large, centred (shrinks to fit a long name).
    name_font = fit_font(d, name, NAME_SIZE, NAME_MAX_W, NAME_MIN_SIZE)
    d.text((600, name_y), name, font=name_font, fill=WHITE, anchor='mm')

    # Subtitle, two lines (shrinks only if a very long name makes line 1 wide).
    sub1 = 'Join the ' + name + ' group \u2014'
    sub2 = 'open in your browser, no account needed.'
    sub_font = fit_font(d, sub1, SUB_SIZE, SUB_MAX_W, 24)
    d.text((600, sub1_y), sub1, font=sub_font, fill=WHITE, anchor='ma')
    d.text((600, sub2_y), sub2, font=sub_font, fill=WHITE, anchor='ma')

    img.save(out, format='JPEG', quality=90, optimize=True)
    data = open(out, 'rb').read()
    print('SHA256 %s BYTES %d' % (hashlib.sha256(data).hexdigest(), len(data)))
    return 0


if __name__ == '__main__':
    sys.exit(main())
