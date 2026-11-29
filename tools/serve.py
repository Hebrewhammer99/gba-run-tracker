"""Serve a folder like GitHub Pages does (no COOP/COEP headers by default), so the
service-worker cross-origin-isolation path is what gets tested.

    python tools/serve.py [dir=dist] [port=8080] [--headers]
"""
import functools
import http.server
import sys
from pathlib import Path

args = [a for a in sys.argv[1:] if not a.startswith("--")]
root = Path(args[0] if args else "dist").resolve()
port = int(args[1]) if len(args) > 1 else 8080
send_coi = "--headers" in sys.argv


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".wasm": "application/wasm",
        ".js": "text/javascript",
        ".webmanifest": "application/manifest+json",
    }

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        if send_coi:
            self.send_header("Cross-Origin-Opener-Policy", "same-origin")
            self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        super().end_headers()


print(f"serving {root} on http://localhost:{port} (COI headers: {send_coi})")
http.server.ThreadingHTTPServer(("127.0.0.1", port),
                                functools.partial(Handler, directory=str(root))).serve_forever()
