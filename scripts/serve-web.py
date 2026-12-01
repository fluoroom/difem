#!/usr/bin/env python3
"""Serve web/ for development.

The source page links style.css, pkg/dv8.js and app.js and fetches
pkg/dv8_bg.wasm, so it must be opened over HTTP (file:// blocks the wasm
fetch). Run scripts/build-web.sh once to generate web/pkg, then:

    python3 scripts/serve-web.py
    # open http://127.0.0.1:8000/

For a single offline file use dist/difem.html instead.
"""
import argparse
import functools
import http.server
import mimetypes
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent / "web"

mimetypes.add_type("application/wasm", ".wasm")


class Handler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        # Always pick up edited app.js / style.css on reload.
        self.send_header("Cache-Control", "no-store, max-age=0")
        super().end_headers()

    def log_message(self, fmt, *args):
        sys.stderr.write("web: " + (fmt % args) + "\n")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8000)
    args = ap.parse_args()

    if not (ROOT / "pkg" / "dv8.js").exists():
        print("note: web/pkg is missing; run scripts/build-web.sh first", file=sys.stderr)

    handler = functools.partial(Handler, directory=str(ROOT))
    with http.server.ThreadingHTTPServer((args.host, args.port), handler) as srv:
        host, port = srv.server_address[:2]
        print(f"serving {ROOT} at http://{host}:{port}/", flush=True)
        try:
            srv.serve_forever()
        except KeyboardInterrupt:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
