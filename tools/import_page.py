"""Copy the TrailsBI report page into the visual as src/generated/page.ts.

The visual shows the same page the trailsbi command writes, so its markup, styles
and script come straight from the trailsbi package rather than being kept twice.
Run this after upgrading trailsbi:

    python tools/import_page.py                     # uses the installed trailsbi
    python tools/import_page.py --src ../trailsbi/src   # or a checkout of the repo

The page's markup is turned into an element tree here (PAGE_BODY), so the visual builds it
with createElement at run time and never parses markup. The project name (__TITLE__) is
the only thing filled at run time, as text; everything else is filled here.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from html.parser import HTMLParser
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "src" / "generated" / "page.ts"
RUNTIME = {"TITLE", "BOOT", "DATA"}
VOID = {"area", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"}


class TreeBuilder(HTMLParser):
    """Markup as nested [tag, {attributes}, [children]] lists; text stays a plain string."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.root = ["#root", {}, []]
        self.stack = [self.root]

    def handle_starttag(self, tag, attrs):
        node = [tag, {k: ("" if v is None else v) for k, v in attrs}, []]
        self.stack[-1][2].append(node)
        if tag not in VOID:
            self.stack.append(node)

    def handle_startendtag(self, tag, attrs):
        self.stack[-1][2].append([tag, {k: ("" if v is None else v) for k, v in attrs}, []])

    def handle_endtag(self, tag):
        for i in range(len(self.stack) - 1, 0, -1):
            if self.stack[i][0] == tag:
                del self.stack[i:]
                return

    def handle_data(self, data):
        if data.strip() or (self.stack[-1][2] and data):
            self.stack[-1][2].append(data)


def body_tree(markup: str) -> list:
    """The page body as an element tree. SVG keeps its case-sensitive attribute names."""
    b = TreeBuilder()
    b.feed(markup)
    b.close()
    case = {"viewbox": "viewBox", "preserveaspectratio": "preserveAspectRatio"}

    def fix(node):
        if isinstance(node, str):
            return node
        tag, attrs, kids = node
        attrs = {case.get(k, k): v for k, v in attrs.items()}
        return [tag, attrs, [fix(k) for k in kids if not (isinstance(k, str) and not k.strip())]]

    return [fix(k) for k in b.root[2] if not isinstance(k, str)]


def between(text: str, start: str, end: str) -> str:
    i = text.index(start) + len(start)
    return text[i:text.index(end, i)]


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--src", help="path to a trailsbi checkout's src folder (default: the installed package)")
    args = ap.parse_args()
    if args.src:
        sys.path.insert(0, str(Path(args.src).resolve()))

    from trailsbi import brand, icons, render

    if not hasattr(icons, "icon_trees"):
        raise SystemExit("This visual needs trailsbi 1.3.0 or later (icons as element trees)")

    html = render.page_template()
    values = {
        "FAVICON": brand.FAVICON,
        "MARKVB": brand.MARK_VB,
        "MARK": brand.MARK_SVG,
        "LOGOVB": brand.LOGO_VB,
        "LOGO": brand.LOGO_SVG,
        "TAGLINE": brand.TAGLINE,
        "VERSION": brand.VERSION,
    }

    def fill(part: str) -> str:
        def sub(m: re.Match) -> str:
            key = m.group(1)
            if key in RUNTIME:
                return m.group(0)
            if key not in values:
                raise SystemExit(f"Unknown placeholder __{key}__ in the TrailsBI page")
            return values[key]

        return re.sub(r"__([A-Z]+)__", sub, part)

    css = between(html, "<style>", "</style>")
    body = between(html, "<body>\n", '<script id="icons"').replace("__BOOT__", "")
    body = re.sub(r"<noscript>.*?</noscript>", "", body, flags=re.S)
    script = between(html, '"use strict";\n', "})();\n</script>")
    script = fill(script)
    if re.search(r"__[A-Z]+__", script):
        raise SystemExit("A placeholder was left in the page script")
    for name in ("dxDownload", "switchTab", "openTab", "toast"):
        if f"function {name}(" not in script:
            raise SystemExit(f"The page no longer defines {name}(); update the hooks in tools/import_page.py")
    # A visual cannot hand the viewer a file, so the page's Cleanup (whose point is saving a
    # filter file) stays off: the page hides it when CAN_DOWNLOAD is false.
    n = script.count("var CAN_DOWNLOAD = true;")
    if n != 1:
        found = "no longer has" if not n else f"has {n} copies of"
        raise SystemExit(f"The page {found} `var CAN_DOWNLOAD = true;`; update the Cleanup hook in tools/import_page.py")
    script = script.replace("var CAN_DOWNLOAD = true;", "var CAN_DOWNLOAD = false;")
    # Whatever way a later page finds into Cleanup, it goes through setCleanup(): the hook
    # below lets it only switch Cleanup off, and style/visual.less hides its controls.
    if "function setCleanup(" not in script:
        raise SystemExit("The page no longer defines setCleanup(); update the Cleanup hook in tools/import_page.py")

    icons_js = json.dumps(json.dumps(icons.icon_trees()).replace("<", "\\u003c"))
    tree = body_tree(fill(body))
    module = f"""// @ts-nocheck
/* Generated by tools/import_page.py from trailsbi {brand.VERSION}. Do not edit by hand. */

export const TRAILSBI_VERSION = {json.dumps(brand.VERSION)};
export const PAGE_CSS = {json.dumps(fill(css))};
export const PAGE_BODY = {json.dumps(tree, ensure_ascii=False)};
export const PAGE_ICONS = {icons_js};

/** Runs the TrailsBI page script against the markup already in the document.
 *  CAN_DOWNLOAD is false here, so the page's Cleanup is hidden, and setCleanup()
 *  only ever switches it off.
 *  hooks.download(name, blob, toast) replaces the page's own file download.
 *  hooks.canOpen(view) decides whether a view may open; when it says no,
 *  hooks.blocked(view, toast) is told instead. Returns {{ open(view), current() }}. */
export function runPage(hooks) {{
"use strict";
{script}
if (hooks && hooks.download) {{
  dxDownload = function (name, blob) {{ hooks.download(name, blob, toast); }};
}}
var cleanupSwitch = setCleanup;
setCleanup = function () {{ cleanupSwitch(false); }};
var openView = switchTab;
if (hooks && hooks.canOpen) {{
  switchTab = function (name) {{
    if (hooks.canOpen(name)) openView(name);
    else if (hooks.blocked) hooks.blocked(name, toast);
  }};
}}
return {{ open: function (name) {{ openView(name); }}, current: openTab }};
}}
"""
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(module, encoding="utf-8")
    print(f"Wrote {OUT.relative_to(ROOT)} from trailsbi {brand.VERSION} ({OUT.stat().st_size // 1024} KB)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
