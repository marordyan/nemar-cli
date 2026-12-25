"""A local public catalog for the tests: real HTTP on a loopback port.

`public_catalog()` is one server per process that lists every dataset as public, for tests that
are about something else. `serve_catalog(answer)` is for the tests of the public check itself.
"""

from __future__ import annotations

import functools
import json
import threading
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def serve_catalog(
    answer: Callable[[str], tuple[int, object]],
) -> tuple[ThreadingHTTPServer, list[str]]:
    """A running server, and the paths it was asked for. `answer(dataset_id)` gives the status
    and the JSON body of `GET /datasets/<id>`. The caller shuts it down."""
    asked: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802 - BaseHTTPRequestHandler API
            asked.append(self.path)
            status, doc = answer(self.path.rsplit("/", 1)[-1])
            body = json.dumps(doc).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, asked


def base_url(server: ThreadingHTTPServer) -> str:
    return f"http://127.0.0.1:{server.server_port}"


@functools.cache
def public_catalog() -> str:
    """The base URL of a catalog where every dataset is public and no other field is set."""
    server, _ = serve_catalog(
        lambda dataset_id: (200, {"dataset": {"dataset_id": dataset_id, "visibility": "public"}})
    )
    return base_url(server)
