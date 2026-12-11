#!/usr/bin/env bash
# Smoke-test the running service without any extra dependencies (python3 only).
set -euo pipefail
BASE="${BASE:-http://127.0.0.1:8787}"
HERE="$(cd "$(dirname "$0")" && pwd)"

echo "== health =="
curl -s "$BASE/health"; echo

echo "== models =="
curl -s "$BASE/v1/models"; echo

echo "== /parse (messy pasted diff) =="
python3 - "$HERE/messy-diff.txt" <<'PY' | curl -s -X POST "$BASE/parse" -H 'Content-Type: application/json' --data-binary @-; echo
import json, sys
print(json.dumps({"text": open(sys.argv[1], encoding="utf-8").read()}))
PY

# Build an opencode-like request body from any example diff.
request() {
python3 - "$1" "$2" <<'PY'
import json, sys
text = open(sys.argv[1], encoding="utf-8").read()
stream = sys.argv[2] == "stream"
tools = [
  {"type":"function","function":{"name":"edit","parameters":{"type":"object","properties":{"path":{},"oldString":{},"newString":{},"replaceAll":{}},"required":["path","oldString","newString"]}}},
  {"type":"function","function":{"name":"write","parameters":{"type":"object","properties":{"path":{},"content":{}},"required":["path","content"]}}},
  {"type":"function","function":{"name":"patch","parameters":{"type":"object","properties":{"patchText":{}},"required":["patchText"]}}},
  {"type":"function","function":{"name":"bash","parameters":{"type":"object","properties":{"command":{}},"required":["command"]}}},
  {"type":"function","function":{"name":"read","parameters":{"type":"object","properties":{"path":{}},"required":["path"]}}},
]
body = {"model":"symbolic-edit","messages":[{"role":"system","content":"harness context"},{"role":"user","content":text}],"tools":tools,"tool_choice":"auto"}
if stream:
    body["stream"] = True
    body["stream_options"] = {"include_usage": True}
print(json.dumps(body))
PY
}

echo "== non-streaming chat completion =="
request "$HERE/messy-diff.txt" plain | curl -s -X POST "$BASE/v1/chat/completions" -H 'Content-Type: application/json' --data-binary @-; echo

echo "== streaming chat completion (SSE) =="
request "$HERE/begin-patch.txt" stream | curl -sN -X POST "$BASE/v1/chat/completions" -H 'Content-Type: application/json' --data-binary @-; echo

echo "== natural-language request =="
printf '%s' '{"model":"symbolic-edit","messages":[{"role":"user","content":"create file src/notes.md with content: hello symbolic"}],"tools":[{"type":"function","function":{"name":"write","parameters":{"type":"object","properties":{"path":{},"content":{}},"required":["path","content"]}}}]}' \
  | curl -s -X POST "$BASE/v1/chat/completions" -H 'Content-Type: application/json' --data-binary @-; echo

echo "== stats =="
curl -s "$BASE/stats"; echo
