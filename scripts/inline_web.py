#!/usr/bin/env python3
"""Inline the wasm, glue, JS and CSS into one offline HTML file.

The source page (web/index.html) links style.css, pkg/dv8.js and app.js so it
can be developed with a static server. This build replaces those tags with the
same assets inlined, producing dist/difem.html for file:// use.
"""
import base64
import datetime
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
WEB = ROOT / "web"
PKG = WEB / "pkg"

CSS_TAG = '<link rel="stylesheet" href="style.css">'
GLUE_TAG = '<script src="pkg/dv8.js"></script>'
APP_TAG = '<script src="app.js"></script>'


def read(path: pathlib.Path) -> str:
    return path.read_text(encoding="utf-8")


def replace_once(html: str, needle: str, replacement: str, what: str) -> str:
    if needle not in html:
        print(f"error: index.html is missing {what}", file=sys.stderr)
        raise SystemExit(1)
    return html.replace(needle, replacement, 1)


def safe_js(source: str) -> str:
    # Avoid prematurely closing the inline <script> element.
    return source.replace("</script", "<\\/script")


def main() -> int:
    html = read(WEB / "index.html")
    css = read(WEB / "style.css")
    app = read(WEB / "app.js")
    glue = read(PKG / "dv8.js")
    wasm = (PKG / "dv8_bg.wasm").read_bytes()

    b64 = base64.b64encode(wasm).decode("ascii")

    html = replace_once(html, CSS_TAG, "<style>\n" + css + "\n</style>",
                        "the style.css link")
    html = replace_once(
        html,
        GLUE_TAG,
        '<script>window.__DV8_WASM_B64="' + b64 + '";</script>\n<script>'
        + safe_js(glue) + "</script>",
        "the pkg/dv8.js script tag",
    )
    html = replace_once(html, APP_TAG, "<script>" + safe_js(app) + "</script>",
                        "the app.js script tag")

    if any(ph in html for ph in ("__DV8_STYLE__", "__DV8_WASM_B64__",
                                 "__DV8_WASM_GLUE__", "__DV8_APP__")):
        print("error: unresolved build placeholder in the output page", file=sys.stderr)
        return 1

    stamp = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    html = html.replace(
        "</head>",
        f"<!-- difem offline build {stamp} · dv8 engine · wasm {len(wasm)} bytes -->\n</head>",
    )

    out = ROOT / "dist"
    out.mkdir(exist_ok=True)
    (out / "difem.html").write_text(html, encoding="utf-8")
    print(f"wasm {len(wasm)} bytes, html {len(html)} bytes")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
