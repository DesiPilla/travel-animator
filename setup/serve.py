"""Local static server for Travel Animator that disables browser caching,
so edits to the app (or custom_places.json) show up on a normal refresh."""
import http.server
import sys


class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store, must-revalidate")
        super().end_headers()


port = int(sys.argv[1]) if len(sys.argv) > 1 else 8642
http.server.ThreadingHTTPServer(("127.0.0.1", port), NoCacheHandler).serve_forever()
