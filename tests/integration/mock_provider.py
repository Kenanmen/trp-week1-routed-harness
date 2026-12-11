"""Offline mock of an OpenAI-compatible chat endpoint, for testing the router inside real Pi with
zero API calls. It logs which model every request asked for, so we can see whether a routing
decision takes effect at the very next LLM call.

Script (per conversation): call 1 and 2 ask Pi to run `false` (a failing command); call 3+ answer
with text. Usage reports cached tokens the way OpenAI/OpenRouter do (prompt_tokens_details).
"""
import json, sys, time
from http.server import BaseHTTPRequestHandler, HTTPServer

LOG = sys.argv[2] if len(sys.argv) > 2 else "mock-requests.jsonl"

class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))))
        msgs = body.get("messages", [])
        n_tool_results = sum(1 for m in msgs if m.get("role") == "tool")
        prompt_chars = len(json.dumps(msgs))
        with open(LOG, "a") as f:
            f.write(json.dumps({"t": time.time(), "model": body.get("model"), "tool_results": n_tool_results,
                                "auth_slot": (self.headers.get("authorization") or "")[-3:]}) + "\n")
        prompt_tokens = prompt_chars // 4
        usage = {"prompt_tokens": prompt_tokens, "completion_tokens": 20, "total_tokens": prompt_tokens + 20,
                 "prompt_tokens_details": {"cached_tokens": max(0, prompt_tokens - 300) if n_tool_results else 0}}
        if n_tool_results < 2:
            delta = {"role": "assistant", "tool_calls": [{"index": 0, "id": f"call_{n_tool_results}", "type": "function",
                     "function": {"name": "bash", "arguments": json.dumps({"command": "false"})}}]}
            finish = "tool_calls"
        else:
            delta = {"role": "assistant", "content": "Done."}
            finish = "stop"
        chunks = [
            {"id": "x", "object": "chat.completion.chunk", "model": body.get("model"), "choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
            {"id": "x", "object": "chat.completion.chunk", "model": body.get("model"), "choices": [{"index": 0, "delta": {}, "finish_reason": finish}]},
            {"id": "x", "object": "chat.completion.chunk", "model": body.get("model"), "choices": [], "usage": usage},
        ]
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        for c in chunks:
            self.wfile.write(f"data: {json.dumps(c)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")

HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
