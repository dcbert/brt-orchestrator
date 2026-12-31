"""Makes the logo files and the social preview. See scripts/brand/README.md."""

import base64
import os
import subprocess
import sys
from pathlib import Path

import uharfbuzz as hb
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

ROOT = Path(__file__).resolve().parents[2]
OUT = Path(os.environ.get("BRAND_OUT", ROOT / "docs/assets"))
FONT = os.environ.get("FIGTREE_TTF")
if not FONT:
    sys.exit("Set FIGTREE_TTF. See scripts/brand/README.md.")

SENTENCE = ("AI agents on your issues and tickets:", "your tests check, you approve.")

# The colours of packages/web/src/styles.css: logo stations, ink, muted text, floor, and Night.
LIGHT = dict(first="#7282DA", second="#1B36C4", last="#00B889", ink="#14206B", muted="#535C86", ground="#EDF0FA")
DARK = dict(first="#B1BBEB", second="#7282DA", last="#1FD6A4", ink="#FFFFFF", muted="#A9B2DE", ground="#0B1030")

TOP = "M24 8H38A14 14 0 0 1 38 36H24V28H38A6 6 0 0 0 38 16H24Z"
LOW = "M24 28H42A14 14 0 0 1 42 56H24V48H42A6 6 0 0 0 42 36H24Z"
SMALL = "M4 4H20V20H4ZM4 24H20V40H4ZM24 7H38A15 15 0 0 1 38 37H24V27H38A5 5 0 0 0 38 17H24ZM24 27H42A15 15 0 0 1 42 57H24V47H42A5 5 0 0 0 42 37H24Z"

fonts = {}


def text(words, weight, cap_height, x, baseline, track=0.0):
    """The words as one SVG path, so no machine needs the font. Returns the path and where it ends."""
    if weight not in fonts:
        font = instantiateVariableFont(TTFont(FONT), {"wght": weight})
        font.flavor = None
        tmp = ROOT / f".brt/brand/figtree-{weight}.ttf"
        tmp.parent.mkdir(parents=True, exist_ok=True)
        font.save(tmp)
        fonts[weight] = (font, hb.Font(hb.Face(hb.Blob.from_file_path(str(tmp)))))
    font, shaper = fonts[weight]
    scale = cap_height / font["OS/2"].sCapHeight
    buffer = hb.Buffer()
    buffer.add_str(words)
    buffer.guess_segment_properties()
    hb.shape(shaper, buffer, {"kern": True, "liga": False})
    glyphs = font.getGlyphSet()
    pen = SVGPathPen(glyphs, ntos=lambda v: f"{v:.2f}".rstrip("0").rstrip("."))
    for glyph, position in zip(buffer.glyph_infos, buffer.glyph_positions):
        place = (scale, 0, 0, -scale, x + position.x_offset * scale, baseline)
        glyphs[font.getGlyphName(glyph.codepoint)].draw(TransformPen(pen, place))
        x += position.x_advance * scale + track
    return pen.getCommands(), x - track


def stations(first, second, last):
    return "".join(f'<rect x="4" y="{y}" width="16" height="16" rx="4" fill="{colour}"/>' for y, colour in ((4, first), (24, second), (44, last)))


def symbol(colours):
    parts = stations(colours["first"], colours["second"], colours["last"])
    return f'{parts}<path fill="{colours["first"]}" d="{TOP}"/><path fill="{colours["second"]}" d="{LOW}"/>'


def one_colour(colour, last):
    return f'{stations(colour, colour, last)}<path fill="{colour}" d="{TOP}{LOW}"/>'


def lockup(colours):
    """Symbol and name in a box of 64 units in height. Returns the drawing and its width."""
    short, end = text("BRT", 800, 25, 76, 44.5, -0.3)
    long, end = text("Orchestrator", 600, 25, end + 9.5, 44.5, -0.4)
    return f'{symbol(colours)}<path fill="{colours["ink"]}" d="{short}{long}"/>', end + 4


def stacked(colours):
    """Symbol with the name in two lines beside it, as high as the symbol."""
    short, first = text("BRT", 800, 23, 76, 27.5, -0.3)
    long, second = text("Orchestrator", 600, 23, 76, 60, -0.4)
    return f'{symbol(colours)}<path fill="{colours["ink"]}" d="{short}{long}"/>', max(first, second) + 4


def svg(width, height, label, body, view=None):
    view = view or f"0 0 {width:g} {height:g}"
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{view}" width="{width:g}" height="{height:g}" role="img" aria-label="{label}">'
        f"<title>{label}</title>{body}</svg>\n"
    )


def post(colours):
    """The picture that a link to the repository shows: name, sentence and the evaluation page, large enough to read."""
    shot = base64.b64encode((ROOT / "docs/assets/screenshots/post-evaluate.png").read_bytes()).decode()
    drawing, _ = lockup(colours)
    body = f'<rect width="1280" height="640" fill="{colours["ground"]}"/>'
    body += f'<g transform="translate(60 56) scale(1.125)">{drawing}</g>'
    for words, weight, colour, baseline in ((SENTENCE[0], 700, colours["ink"], 84), (SENTENCE[1], 500, colours["muted"], 124)):
        _, end = text(words, weight, 19, 0, baseline)
        path, _ = text(words, weight, 19, 1220 - end, baseline)
        body += f'<path fill="{colour}" d="{path}"/>'
    frame = "M60 640V188A12 12 0 0 1 72 176H1208A12 12 0 0 1 1220 188V640"
    body += f'<clipPath id="page"><path d="{frame}Z"/></clipPath>'
    body += f'<image x="60" y="176" width="1160" height="501" clip-path="url(#page)" href="data:image/png;base64,{shot}"/>'
    body += f'<path d="{frame}" fill="none" stroke="{colours["second"]}" stroke-width="2"/>'
    return svg(1280, 640, f"BRT Orchestrator. {' '.join(SENTENCE)}", body)


OUT.mkdir(parents=True, exist_ok=True)
for name, make, colours in (("logo", lockup, LIGHT), ("logo-dark", lockup, DARK), ("logo-stacked", stacked, LIGHT), ("logo-stacked-dark", stacked, DARK)):
    drawing, width = make(colours)
    (OUT / f"{name}.svg").write_text(svg(round(width, 3), 64, "BRT Orchestrator", drawing))
for name, colour in (("symbol-black", "#111"), ("symbol-white", "#fff")):
    (OUT / f"{name}.svg").write_text(svg(64, 64, "BRT Orchestrator", one_colour(colour, colour), "-2 0 64 64"))
tile = f'<rect width="96" height="96" rx="21" fill="#1B36C4"/><g transform="translate(12.500 10) scale(1.1875)">{one_colour("#fff", "#5BF0C5")}</g>'
(OUT / "app-icon.svg").write_text(svg(96, 96, "BRT Orchestrator", tile))
social = ROOT / ".brt/brand/social.svg"
social.parent.mkdir(parents=True, exist_ok=True)
social.write_text(post(DARK))
subprocess.run(["rsvg-convert", "-o", str(OUT / "social-preview.png"), str(social)], check=True)

favicon = f'<rect width="32" height="32" rx="7" fill="#1B36C4"/><g transform="translate(4.500 3) scale(.4063)"><path fill="#fff" d="{SMALL}"/><path fill="#5BF0C5" d="M4 44H20V60H4Z"/></g>'
if "BRAND_OUT" not in os.environ:
    (ROOT / "packages/web/public/favicon.svg").write_text(
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" role="img" aria-label="BRT Orchestrator"><title>BRT Orchestrator</title>{favicon}</svg>\n'
    )
print("made logo files, app icon, social preview and favicon")
