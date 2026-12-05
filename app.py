"""Databricks Apps entry point: serves Travel Animator as a static site."""
import http.server
import os
from functools import partial

ROOT = os.path.dirname(os.path.abspath(__file__))
PORT = int(os.environ.get("DATABRICKS_APP_PORT", "8000"))


class Handler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()


http.server.ThreadingHTTPServer(
    ("0.0.0.0", PORT), partial(Handler, directory=ROOT)
).serve_forever()
