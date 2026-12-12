"""Offline mock of an OpenAI-compatible chat endpoint, for testing the router inside real Pi with
zero API calls. It logs which model every request asked for, so we can see whether a routing
decision takes effect at the very next LLM call.

Script (per conversation): call 1 and 2 ask Pi to run `false` (a failing command); call 3+ answer
with text. Usage reports cached tokens the way OpenAI/OpenRouter do (prompt_tokens_details).
"""
import json, os, sys, time
from http.server import BaseHTTPRequestHandler, HTTPServer

LOG = sys.argv[2] if len(sys.argv) > 2 else "mock-requests.jsonl"
# MOCK_429=minute|day: the first Gemini-format request gets a 429 shaped like Google's (QuotaFailure +
# RetryInfo). "minute" uses a per-minute quotaId and a 2s delay; "day" a per-day quotaId and "1s".
MOCK_429 = os.environ.get("MOCK_429", "")
STATE = {"gemini_calls": 0, "openai_calls": 0}
# MOCK_SUBTASK=1: the parent's first call asks for the `subtask` tool; inside the sub-task (its prompt
# holds the spec) the model loops forever on a harmless command without progress, like the fusesoc run.
MOCK_SUBTASK = os.environ.get("MOCK_SUBTASK", "") == "1"

class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))))
        if ":streamGenerateContent" in self.path:
            return self.gemini(body)
        STATE["openai_calls"] += 1
        # MOCK_429=bare: the first OpenAI-format request gets NVIDIA's bare 429 (no Retry-After, no delay).
        if MOCK_429 == "bare" and STATE["openai_calls"] == 1:
            data = json.dumps({"status": 429, "title": "Too Many Requests"}).encode()
            with open(LOG, "a") as f:
                f.write(json.dumps({"t": time.time(), "model": body.get("model"), "status": 429, "bare": True}) + "\n")
            self.send_response(429)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        msgs = body.get("messages", [])
        n_tool_results = sum(1 for m in msgs if m.get("role") == "tool")
        prompt_chars = len(json.dumps(msgs))
        with open(LOG, "a") as f:
            f.write(json.dumps({"t": time.time(), "model": body.get("model"), "effort": body.get("reasoning_effort"), "tool_results": n_tool_results,
                                "auth_slot": (self.headers.get("authorization") or "")[-3:]}) + "\n")
        prompt_tokens = prompt_chars // 4
        usage = {"prompt_tokens": prompt_tokens, "completion_tokens": 20, "total_tokens": prompt_tokens + 20,
                 "prompt_tokens_details": {"cached_tokens": max(0, prompt_tokens - 300) if n_tool_results else 0}}
        in_subtask = "Sub-task spec" in json.dumps([m for m in msgs if m.get("role") == "user"])
        if MOCK_SUBTASK and in_subtask:
            delta = {"role": "assistant", "content": f"still looking ({n_tool_results})", "tool_calls": [{"index": 0, "id": f"call_s{n_tool_results}", "type": "function",
                     "function": {"name": "bash", "arguments": json.dumps({"command": "true"})}}]}
            finish = "tool_calls"
        elif MOCK_SUBTASK and n_tool_results == 0:
            delta = {"role": "assistant", "tool_calls": [{"index": 0, "id": "call_sub", "type": "function",
                     "function": {"name": "subtask", "arguments": json.dumps({"goal": "Explore the code and implement the property", "done_when": "tests pass"})}}]}
            finish = "tool_calls"
        elif MOCK_SUBTASK:
            delta = {"role": "assistant", "content": "Done."}
            finish = "stop"
        elif n_tool_results < 2:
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

    def gemini(self, body):
        """Gemini-format endpoint (GEMINI_A=1 in run.sh). Like real Gemini 3, it rejects a request whose
        model steps have function calls but no thought signature on the first one (HTTP 400)."""
        contents = body.get("contents", [])
        model = self.path.split("/models/")[-1].split(":")[0]
        STATE["gemini_calls"] += 1
        if MOCK_429 and STATE["gemini_calls"] == 1:
            per = "Minute" if MOCK_429 == "minute" else "Day"
            err = {"error": {"code": 429, "status": "RESOURCE_EXHAUSTED",
                   "message": "You exceeded your current quota, please check your plan and billing details. (mock)",
                   "details": [{"@type": "type.googleapis.com/google.rpc.QuotaFailure",
                                "violations": [{"quotaId": f"GenerateRequestsPer{per}PerProjectPerModel-FreeTier"}]},
                               {"@type": "type.googleapis.com/google.rpc.RetryInfo", "retryDelay": "2s" if per == "Minute" else "1s"}]}}
            with open(LOG, "a") as f:
                f.write(json.dumps({"t": time.time(), "model": model, "format": "gemini", "status": 429, "per": per}) + "\n")
            data = json.dumps(err).encode()
            self.send_response(429)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        missing = 0
        for c in contents:
            calls = [p for p in c.get("parts", []) if "functionCall" in p] if c.get("role") == "model" else []
            if calls and not calls[0].get("thoughtSignature"):
                missing += 1
        n_tool_results = sum(1 for c in contents for p in c.get("parts", []) if "functionResponse" in p)
        with open(LOG, "a") as f:
            f.write(json.dumps({"t": time.time(), "model": model, "tool_results": n_tool_results, "format": "gemini",
                                "unsigned_function_call_steps": missing}) + "\n")
        if missing:
            err = {"error": {"code": 400, "status": "INVALID_ARGUMENT",
                             "message": "Function call is missing a thought_signature in functionCall parts. (mock)"}}
            data = json.dumps(err).encode()
            self.send_response(400)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        prompt_tokens = len(json.dumps(contents)) // 4
        chunk = {"candidates": [{"content": {"role": "model", "parts": [{"text": "Done."}]}, "finishReason": "STOP", "index": 0}],
                 "usageMetadata": {"promptTokenCount": prompt_tokens, "candidatesTokenCount": 20,
                                   "totalTokenCount": prompt_tokens + 20}, "modelVersion": model}
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())

HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
