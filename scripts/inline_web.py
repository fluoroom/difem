#!/usr/bin/env python3
"""Inline the wasm, glue, JS and CSS into one offline HTML file."""
import base64
import datetime
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
WEB = ROOT / "web"
PKG = WEB / "pkg"


def read(path: pathlib.Path) -> str:
    return path.read_text(encoding="utf-8")


def main() -> int:
    html = read(WEB / "index.html")
    css = read(WEB / "style.css")
    app = read(WEB / "app.js")
    glue = read(PKG / "dv8.js")
    wasm = (PKG / "dv8_bg.wasm").read_bytes()
    ambe_path = WEB / "ambe.wasm"
    if not ambe_path.exists():
        print("error: web/ambe.wasm is missing; run scripts/build-ambe.sh", file=sys.stderr)
        return 1
    ambe = ambe_path.read_bytes()

    if "__DV8_WASM_B64__" not in html:
        print("error: index.html is missing the __DV8_WASM_B64__ placeholder", file=sys.stderr)
        return 1

    b64 = base64.b64encode(wasm).decode("ascii")

    def safe_js(source: str) -> str:
        # Avoid prematurely closing the inline <script> element.
        return source.replace("</script", "<\\/script")

    ambe_b64 = base64.b64encode(ambe).decode("ascii")
    html = html.replace("__DV8_STYLE__", css)
    html = html.replace("__DV8_AMBE_B64__", 'window.__DV8_AMBE_B64="' + ambe_b64 + '";')
    html = html.replace("__DV8_WASM_B64__", 'window.__DV8_WASM_B64="' + b64 + '";')
    html = html.replace("__DV8_WASM_GLUE__", safe_js(glue))
    html = html.replace("__DV8_APP__", safe_js(app))
    stamp = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    html = html.replace(
        "</head>",
        f"<!-- difem offline build {stamp} · dv8 engine · wasm {len(wasm)} bytes -->\n</head>",
    )

    out = ROOT / "dist"
    out.mkdir(exist_ok=True)
    (out / "difem.html").write_text(html, encoding="utf-8")
    print(f"wasm {len(wasm)} bytes, ambe {len(ambe)} bytes, html {len(html)} bytes")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
