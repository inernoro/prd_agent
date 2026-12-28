"""Loopback-only upstream fixture. The two official agent runtimes run unmodified."""
import json
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def _responses(index, args):
    item = ({"type": "function_call", "name": "project_replace", "arguments": json.dumps(args),
             "call_id": "call_1", "id": "fc_1", "status": "completed"} if index == 0 else
            {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "draft saved"}],
             "id": "msg_2", "status": "completed"})
    response = {"id": f"resp_{index}", "status": "completed", "output": [item]}
    return [
        {"type": "response.created", "response": {**response, "status": "in_progress", "output": []}},
        {"type": "response.output_item.added", "output_index": 0, "item": item},
        {"type": "response.output_item.done", "output_index": 0, "item": item},
        {"type": "response.completed", "response": response},
    ]


def _messages(index, args, model):
    use_tool = index == 0
    block = ({"type": "tool_use", "name": "mcp__project__project_replace", "input": {}, "id": "toolu_1"}
             if use_tool else {"type": "text", "text": ""})
    delta = ({"type": "input_json_delta", "partial_json": json.dumps(args)}
             if use_tool else {"type": "text_delta", "text": "draft saved"})
    return [
        {"type": "message_start", "message": {"id": f"msg_{index}", "type": "message", "role": "assistant",
                                             "model": model, "content": [], "stop_reason": None,
                                             "usage": {"input_tokens": 20, "output_tokens": 0}}},
        {"type": "content_block_start", "index": 0, "content_block": block},
        {"type": "content_block_delta", "index": 0, "delta": delta},
        {"type": "content_block_stop", "index": 0},
        {"type": "message_delta", "delta": {"stop_reason": "tool_use" if use_tool else "end_turn"},
         "usage": {"output_tokens": 10}},
        {"type": "message_stop"},
    ]


@contextmanager
def local_gateway(status=200, code=""):
    calls = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            path = self.path.split("?", 1)[0]
            if path not in ("/v1/responses", "/v1/messages"):
                self.send_error(404)
                return
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            index = sum(1 for c in calls if c[0] == path)
            tools = [t.get("name", t.get("type")) for t in body.get("tools", [])]
            key_ok = (self.headers.get("authorization") == "Bearer test-only-key"
                      or self.headers.get("x-api-key") == "test-only-key")
            key_ok = key_ok and self.headers.get("X-Gateway-App-Caller") == "infra-agent.native-project::chat"
            key_ok = key_ok and self.headers.get("X-MAP-Project-Responses") == (
                "native" if path.endswith("responses") else None)
            if path.endswith("responses"):
                def flat(tool):
                    return tool.get("type") == "function" and tool.get("name") and "function" not in tool

                key_ok = key_ok and body.get("store") is False and body.get("stream") is True
                key_ok = key_ok and any(flat(tool) for tool in body["tools"]) and all(
                    flat(tool) or (
                        tool.get("type") == "namespace"
                        and all(flat(t) for t in tool["tools"])
                    ) for tool in body["tools"])
            calls.append((path, body.get("model"), tools, key_ok))
            if status != 200:
                data = json.dumps({"error": {"type": "api_error", "code": code,
                                              "message": f"[{code}] private-sentinel"}}).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            if path.endswith("responses"):
                events = _responses(index, {"path": "app.ts", "before": "baseline", "after": "codex draft"})
            else:
                events = _messages(index, {"path": "app.ts", "before": "codex draft", "after": "extended draft"},
                                   body["model"])
            data = "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", calls
        finally:
            server.shutdown()
            thread.join(1)
