#!/usr/bin/env python3
"""Authenticated receiver for five-minute wristband telemetry CSV windows.

Windows, macOS, and Linux compatible; uses only the Python standard library.
The sender must POST the CSV body to /ingest with Authorization: Bearer TOKEN
and X-File-Name: live_<window-id>.csv headers. See --help for startup options.
"""
from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import os
import re
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

MAX_BYTES = 25 * 1024 * 1024
FILENAME_RE = re.compile(r"^live_[A-Za-z0-9_-]+\.csv$")
CSV_HEADER_PREFIX = b"window_id,window_start_utc,window_end_utc,sample_time_utc,"


def make_handler(output_dir: Path, token: str):
    expected_authorization = f"Bearer {token}"

    class Handler(BaseHTTPRequestHandler):
        server_version = "WristbandCsvReceiver"
        sys_version = ""

        def do_GET(self):
            if urlparse(self.path).path != "/health":
                self.send_error(404)
                return
            self._send_json(200, {"ok": True, "service": "wristband-csv-receiver"})

        def do_POST(self):
            if urlparse(self.path).path != "/ingest":
                self.send_error(404)
                return
            authorization = self.headers.get("Authorization", "")
            if not hmac.compare_digest(authorization, expected_authorization):
                self.send_error(401, "Invalid upload token")
                return

            filename = self.headers.get("X-File-Name", "")
            if not FILENAME_RE.fullmatch(filename):
                self.send_error(400, "Invalid CSV filename")
                return
            try:
                length = int(self.headers.get("Content-Length", "-1"))
            except ValueError:
                length = -1
            if length < 1 or length > MAX_BYTES:
                self.send_error(413 if length > MAX_BYTES else 400, "Invalid CSV body size")
                return

            self.connection.settimeout(30)
            try:
                payload = self.rfile.read(length)
            except OSError:
                self.send_error(408, "Timed out reading CSV body")
                return
            if len(payload) != length or not payload.splitlines()[0].startswith(CSV_HEADER_PREFIX):
                self.send_error(400, "Body is not a wristband telemetry CSV")
                return

            destination = output_dir / filename
            if destination.exists():
                existing = destination.read_bytes()
                if hmac.compare_digest(hashlib.sha256(existing).digest(), hashlib.sha256(payload).digest()):
                    self._send_json(200, {"ok": True, "filename": filename, "bytes": len(payload), "duplicate": True})
                else:
                    self.send_error(409, "A different file already exists with this name")
                return

            temporary = None
            try:
                fd, temporary = tempfile.mkstemp(prefix=".upload-", suffix=".part", dir=output_dir)
                with os.fdopen(fd, "wb") as handle:
                    handle.write(payload)
                    handle.flush()
                    os.fsync(handle.fileno())
                # Publish atomically without replacing a file that another request
                # may have created after the first existence check. Windows rename
                # fails if the destination exists; POSIX hard-link creation is atomic
                # and likewise fails rather than replacing it.
                try:
                    if os.name == "nt":
                        os.rename(temporary, destination)
                    else:
                        os.link(temporary, destination)
                        os.unlink(temporary)
                    temporary = None
                except FileExistsError:
                    existing = destination.read_bytes()
                    if hmac.compare_digest(hashlib.sha256(existing).digest(), hashlib.sha256(payload).digest()):
                        self._send_json(200, {"ok": True, "filename": filename, "bytes": len(payload), "duplicate": True})
                    else:
                        self.send_error(409, "A different file already exists with this name")
                    return
            except OSError as error:
                self.send_error(500, f"Could not save CSV: {error}")
                return
            finally:
                if temporary and os.path.exists(temporary):
                    os.unlink(temporary)

            self._send_json(201, {"ok": True, "filename": filename, "bytes": len(payload), "duplicate": False})
            print(f"Saved {filename} ({len(payload)} bytes)", flush=True)

        def _send_json(self, status: int, value: dict):
            body = json.dumps(value).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, fmt, *args):
            # BaseHTTPRequestHandler logs paths and status codes, never headers
            # or request bodies; the bearer token and CSV data stay out of logs.
            print(f"[{self.log_date_time_string()}] {fmt % args}", flush=True)

    return Handler


def parse_port(value: str) -> int:
    try:
        port = int(value)
    except ValueError as error:
        raise argparse.ArgumentTypeError("port must be an integer") from error
    if not 1 <= port <= 65535:
        raise argparse.ArgumentTypeError("port must be between 1 and 65535")
    return port


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", required=True, help="Folder where received CSV files are saved")
    parser.add_argument(
        "--host",
        default="0.0.0.0",
        help="Address to listen on; for Tailscale, prefer this computer's Tailscale IP",
    )
    parser.add_argument("--port", type=parse_port, default=8788)
    args = parser.parse_args()

    token = os.environ.get("CSV_RECEIVER_TOKEN", "")
    if len(token) < 24:
        raise SystemExit("Set CSV_RECEIVER_TOKEN to a random secret of at least 24 characters")

    output_dir = Path(args.directory).expanduser().resolve()
    output_dir.mkdir(parents=True, exist_ok=True)
    server = ThreadingHTTPServer((args.host, args.port), make_handler(output_dir, token))
    print(f"Wristband CSV receiver listening on {args.host}:{args.port}; saving into {output_dir}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
