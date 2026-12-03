#!/usr/bin/env python3
"""Regenerate og-image.jpg (1200x630) for the Global Chat share preview.

Composition (Dec 2026 redesign): the group picture, full-bleed.
The logo is drawn COVER-FIT across the whole 1200x630 frame — no
small circle, no big group-name letter, no tagline text, no app "G"
logo anywhere. The preview card then shows only the group image,
the group name (from og:title) and the link — nothing else.

  * With a custom group logo (--logo <file>): the picture is scaled
    to cover 1200x630 (centre-cropped, never letterboxed) and saved
    as JPEG. A mild sharpen compensates for upscaling a small logo.
  * No custom group logo (--logo omitted): a plain fill in the
    logo's dark navy, no text — the name still comes from og:title.
    (The current group has a logo, so this is only a fallback.)

The app's own "G" logo is NEVER drawn here (user decision, 2 Dec
2026) — not as the hero, not as a badge, not anywhere.

Usage:
  python3 regenerate-og-image.py --name "X" [--logo /path/to/logo.png] [--out og-image.jpg]

--name is accepted for interface compatibility (preview-sync passes
it) but is no longer drawn on the image. Prints
"SHA256 <hex> BYTES <n>" for the written file on success.
"""
import argparse
import hashlib
import os
import sys

from PIL import Image, ImageFilter

W, H = 1200, 630
NAVY = (14, 14, 42)     # dark navy, matches the group logo's background


def cover_fit(im, w, h):
    """Scale `im` to cover w x h, centre-cropped. Never letterboxes."""
    im = im.convert('RGB')
    scale = max(w / im.width, h / im.height)
    nw, nh = int(round(im.width * scale)), int(round(im.height * scale))
    im = im.resize((nw, nh), Image.LANCZOS)
    left = (nw - w) // 2
    top = (nh - h) // 2
    im = im.crop((left, top, left + w, top + h))
    return im


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--name', required=True, help='current group name (accepted, not drawn)')
    ap.add_argument('--logo', default=None, help='path to the group logo image (optional)')
    ap.add_argument('--out', default=None, help='output JPEG path (default: og-image.jpg next to index.html)')
    args = ap.parse_args()

    here = os.path.dirname(os.path.abspath(__file__))
    out = args.out or os.path.join(os.path.dirname(here), 'og-image.jpg')

    if args.logo:
        # The group picture, full-bleed across the whole preview.
        # Nothing else is drawn: no circle, no letter, no tagline,
        # no app logo — the card shows image + name + link only.
        img = cover_fit(Image.open(args.logo), W, H)
        # A small logo upscaled ~5x softens; a mild sharpen keeps the
        # flat graphic's edges crisp without inventing detail.
        img = img.filter(ImageFilter.UnsharpMask(radius=2, percent=60, threshold=2))
    else:
        # No custom logo: plain navy fill, no text. The group name
        # still reaches the card through og:title.
        img = Image.new('RGB', (W, H), NAVY)

    img.save(out, format='JPEG', quality=90, optimize=True)
    data = open(out, 'rb').read()
    print('SHA256 %s BYTES %d' % (hashlib.sha256(data).hexdigest(), len(data)))
    return 0


if __name__ == '__main__':
    sys.exit(main())
