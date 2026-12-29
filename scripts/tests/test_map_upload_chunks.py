"""Loopback-only transport tests for the packaged MAP upload helper."""
import hashlib
import importlib.util
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[2] / ".claude/skills/map-agent/scripts/upload_chunks.py"
spec = importlib.util.spec_from_file_location("upload_chunks", SCRIPT)
upload = importlib.util.module_from_spec(spec)
spec.loader.exec_module(upload)


class UploadTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.file = Path(self.folder.name) / "sample.mp4"
        self.file.write_bytes(b"abcdefg")
        self.task = "a" * 32
        self.calls = []
        self.responses = [200, 200]
        case = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                case.calls.append((self.path, self.rfile.read(int(self.headers["Content-Length"])),
                                   self.headers.get("Authorization"), self.headers.get("Content-Type")))
                status = case.responses.pop(0)
                self.send_response(status)
                if status == 307:
                    self.send_header("Location", "/other")
                self.end_headers()
                self.wfile.write(json.dumps({"success": status == 200}).encode())

        server = HTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        self.host = "http://127.0.0.1:%d/prefix" % server.server_port
        self.info = {
            "uploadId": self.task, "targetSiteId": "old", "status": "uploading",
            "totalBytes": 7, "chunkSize": 3, "totalChunks": 3,
            "sha256": hashlib.sha256(b"abcdefg").hexdigest(),
            "uploadToken": "sk-mcp-upload-synthetic", "uploadedChunkIndexes": [1], "uploadedChunks": 1,
            "uploadUrl": self.host + "/api/open/web-pages/chunk-uploads/" + self.task + "/part"
        }

    def send(self, **overrides):
        return upload.send(self.file, self.host, self.task, "old", {**self.info, **overrides})

    def test_send_only_missing_parts_and_retry_current_index(self):
        self.responses = [429, 200, 200]
        with patch.object(upload.time, "sleep") as delay:
            result = self.send()
            delay.assert_called_once()
        self.assertEqual(result["skipped"], 1)
        self.assertEqual([p[1] for p in self.calls], [b"abc", b"abc", b"g"])
        self.assertTrue(self.calls[-1][0].endswith("?index=2"))
        self.assertEqual(self.calls[-1][2:], ("Bearer sk-mcp-upload-synthetic", "application/octet-stream"))

    def test_keep_instance_prefix_when_loopback_returns_origin_relative_route(self):
        part = "/api/open/web-pages/chunk-uploads/" + self.task + "/part"
        origin = self.host.removesuffix("/prefix")
        self.send(uploadUrl=origin + part)
        self.assertEqual([p[0] for p in self.calls],
                         ["/prefix" + part + "?index=0", "/prefix" + part + "?index=2"])
        for bad in (origin + "/other" + part, origin + part.replace(self.task, "b" * 32),
                    origin + part + "?index=0", "https://example.org" + part):
            with self.assertRaises(upload.UploadError):
                self.send(uploadUrl=bad)
        self.assertEqual(len(self.calls), 2)

    def test_no_credentials_or_file_leave_instance_on_mismatch(self):
        for invalid in ({"uploadUrl": "https://example.org/part"}, {"sha256": "0" * 64},
                        {"uploadToken": "sk-ak-synthetic"}, {"status": "saved"},
                        {"targetSiteId": "another"}, {"uploadedChunkIndexes": [3]}):
            with self.assertRaises(upload.UploadError):
                self.send(**invalid)
        self.assertFalse(self.calls)

    def test_redirect_and_expired_credentials_stop(self):
        self.responses = [307, 401]
        with self.assertRaises(upload.UploadError):
            self.send()
        with self.assertRaises(upload.RefreshTicket):
            self.send()
        self.assertEqual(len(self.calls), 2)


if __name__ == "__main__":
    unittest.main()
