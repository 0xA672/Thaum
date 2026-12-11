# Thaum

A deterministic, **zero-model** OpenAI-compatible endpoint for AI-coding harnesses.
It accepts a diff (or a short imperative command) inside an ordinary chat message
and answers with **harness tool calls** — exactly the shape a real LLM would emit —
instead of generated prose. The harness executes those calls.

Built for `opencode v2` (`@opencode/ai/providers/openai-compatible`), but the tool
layer adapts to whatever tools the harness actually sends in the request.

---

## Why this exists

Applying a patch in a normal coding-agent loop costs three things:

1. the model re-reading file context that is already in the prompt,
2. the model re-emitting the changed region as a tool call,
3. frequently a second round trip to fix whitespace drift.

Here the diff the user already holds is normalized once and turned into the
minimal `edit` / `write` / `patch` calls. **No file contents are echoed back, no
model inference, no sampling, no network egress.** Output is typically tens of
tokens even when the harness context is tens of thousands of tokens.

It is "symbolic" in the strict sense: rule-based parsing, deterministic output,
no neural component. Ask it to *explain* code and it will tell you it doesn't.

---

## Quick start

```bash
cd Thaum
node src/server.js
# listening on http://127.0.0.1:8787/v1 (model: symbolic-edit)

curl http://127.0.0.1:8787/health
npm test          # 37 tests, no install needed
npm run demo      # offline parse + token accounting demo
bash examples/requests.sh
```

Zero dependencies, Node.js >= 18. Nothing is installed, nothing is downloaded.

---

## Connect opencode v2

Copy [`examples/opencode.json`](examples/opencode.json) into
`~/.config/opencode/opencode.json` or your project's `opencode.json`
(v2 also reads `.opencode/opencode.json`). Then run `/models` and pick
`symbolic/symbolic-edit`.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "model": "symbolic/symbolic-edit",
  "providers": {
    "symbolic": {
      "name": "Symbolic (local, no model)",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:8787/v1",
        "apiKey": "symbolic-local"
      },
      "models": {
        "symbolic-edit": {
          "modelID": "symbolic-edit",
          "name": "Symbolic Edit (tool calls)",
          "capabilities": { "tools": true, "input": ["text"], "output": ["text"] },
          "limit": { "context": 200000, "output": 8192 }
        }
      }
    }
  }
}
```

Key v2 details: the key is **`providers`** (plural), the runtime is
**`package`**, the URL lives in **`settings.baseURL`** and must end in `/v1`,
and tool calling must be declared with **`capabilities.tools: true`**.
Older opencode releases used `provider` / `npm` / `options.baseURL` /
`tool_call: true`; use [`examples/opencode-v1.json`](examples/opencode-v1.json)
for those.

`settings.apiKey` can be any non-empty string. To actually enforce it, start the
service with the same value in its environment:

```bash
SYMBOLIC_API_KEY=symbolic-local node src/server.js
```

Unauthenticated requests then get `401`. Without that variable the service
accepts any credential (it binds to localhost by default).

---

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/v1/chat/completions` (also `/chat/completions`) | main LLM-shaped endpoint |
| `POST` | `/parse` (also `/v1/parse`) | debug: `{text, tools?}` → normalized text, ops, planned tool calls, warnings |
| `GET` | `/v1/models`, `/models` | OpenAI model list |
| `GET` | `/health` | liveness |
| `GET` | `/stats` | cumulative request / token / format counters |
| `GET` | `/` | service info |

### Response shape

Non-streaming:

```json
{
  "id": "chatcmpl-...",
  "object": "chat.completion",
  "model": "symbolic-edit",
  "choices": [{
    "index": 0,
    "message": {
      "role": "assistant",
      "content": null,
      "tool_calls": [{
        "id": "call_...",
        "type": "function",
        "function": { "name": "edit", "arguments": "{\"path\":...}" }
      }]
    },
    "finish_reason": "tool_calls"
  }],
  "usage": { "prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0 }
}
```

Streaming (`"stream": true`): `text/event-stream` with `chat.completion.chunk`
frames carrying `delta.tool_calls` (name first, then incremental JSON
`arguments`), a `finish_reason: "tool_calls"` frame, an optional `usage` frame
when `stream_options.include_usage` is set, and `data: [DONE]`.

When the harness sends tool results back, the service replies with a short
terminal text and `finish_reason: "stop"` — the agentic loop terminates instead
of re-applying the same diff forever. Requests with `tool_choice: "none"`, no
`tools`, or the `symbolic-echo` model never emit tool calls (that also covers
opencode's title/summary side requests).

---

## Accepted diff formats

| Format | Recognized by | Example |
| --- | --- | --- |
| git / unified diff | `diff --git`, `--- a/…`, `+++ b/…`, `@@ -a,b +c,d @@` | [`examples/messy-diff.txt`](examples/messy-diff.txt) |
| `*** Begin Patch` (apply_patch / opencode `patch`) | `*** Begin Patch`, `*** Add/Update/Delete File`, `*** Move to` | [`examples/begin-patch.txt`](examples/begin-patch.txt) |
| Aider SEARCH/REPLACE | `<<<<<<< SEARCH` … `=======` … `>>>>>>> REPLACE` | [`examples/search-replace.txt`](examples/search-replace.txt) |
| Loose `+`/`-` block | a `File: path` header plus `+`/`-` lines, no hunk header | `File: src/x.js` then `-old` `+new` |
| Whole-file payload | `File: path` / bare path line + fenced content or heredoc | → `write` tool |
| Natural language | short imperative commands | see below |

Also handled: `/dev/null` add/delete, `new file mode`, `deleted file mode`,
`rename from/to`, `Index:`, `\ No newline at end of file`, quoted paths,
`a/` `b/` prefixes, timestamps after a tab in `---` lines, and multiple hunks.

### Messy whitespace

Chat/email pastes are noisy. The normalizer removes:

- CRLF, BOM, zero-width characters, NBSP/full-width spaces in leading indentation,
- Markdown fences (```diff, ~~~), `-----BEGIN PATCH-----` / `<diff>` wrappers,
- `> ` quote prefixes, `│ ` gutters, `12 | ` line-number gutters,
- uniform extra indentation (e.g. a whole diff indented inside a list),
- trailing whitespace on header lines and, by default, on diff body lines
  (the most common cause of `oldString` not matching).

Leading indentation **inside** added/removed/context lines is preserved verbatim.
Set `SYMBOLIC_KEEP_TRAILING_WS=1` for byte-exact trailing whitespace.

Unrecognized prose around the diff ("Sure, here is the patch:") is ignored.

---

## Simple natural-language requests

| You type | What it emits |
| --- | --- |
| `create file src/x.js with content: …` (or content on following lines) | `write` |
| `delete file src/x.js` | `patch` delete / `bash rm` |
| `rename src/a.js to src/b.js` | `patch` move / `bash mv` |
| `replace "old" with "new" in src/x.js` | `edit` |
| `read src/app.js` | `read` |
| `run npm test` / `git status` | `bash` |
| `list src/**/*.ts` / `grep for TODO` | `glob` / `grep` |
| `ping`, `help` | short text reply |
| `explain this code`, `why …?` | honest "I'm not a reasoning model" text |
| `read /tmp/p.diff and apply the patch from the output` | waits for the tool result, then applies the diff it contains |

Anything ambiguous gets a compact clarification — never invented code.

---

## How tool calls are chosen

The service **reads the `tools` array from the request** and maps its internal
operations onto the schemas present. No tool names are hard-coded into the
output:

- `edit` → `edit` / `str_replace_editor` / `replace_in_file` …
- `write` → `write` / `create_file` / `write_file` …
- `patch` → `patch` / `apply_patch`
- `bash` → `bash` / `shell` / `execute` …
- `read`, `glob`, `grep` similarly

Parameter names are resolved by alias, so `path`, `filePath`, `file_path`,
`file` all work; likewise `oldString` / `old_string` / `old_str`, etc. Tools like
`todowrite` are excluded from file-edit matching.

Strategy:

- normal updates → one `edit` call per hunk (`oldString` built from context +
  removed lines, `newString` from context + added lines);
- new files / whole files → `write`;
- deletes, moves, multi-file patches and context-free insertions → a single
  canonical `*** Begin Patch` call **if** the harness exposes a `patch` tool;
  otherwise `bash` fallbacks (`rm`, `mv`, or a base64-encoded Python script for
  insertion at a hunk line number);
- a pure insertion with no context and no `patch`/`bash` tool produces a warning
  instead of a broken edit — add context lines to the diff.

opencode exposes `patch` only for supported GPT models; custom models receive
`edit` and `write`. Both paths are covered.

If your opencode build requires a file to be read before it can be edited, set
`SYMBOLIC_PREFLIGHT_READ=1`: the service emits `read` calls on turn one and the
actual edits on turn two, then terminates. That is an extra round trip, so it is
off by default.

---

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `SYMBOLIC_HOST` | `127.0.0.1` | bind address |
| `SYMBOLIC_PORT` | `8787` | bind port |
| `SYMBOLIC_API_KEY` | *(empty)* | when set, require matching `Bearer` / `X-API-Key` |
| `SYMBOLIC_MODEL_ID` | `symbolic-edit` | default model name |
| `SYMBOLIC_PREFER` | `auto` | `auto` \| `patch` \| `edit` rendering strategy |
| `SYMBOLIC_PREFLIGHT_READ` | `0` | two-turn read-then-edit mode |
| `SYMBOLIC_DEFAULT_PATH` | *(empty)* | fallback path for diffs with no filename |
| `SYMBOLIC_KEEP_TRAILING_WS` | `0` | preserve byte-exact trailing whitespace |
| `SYMBOLIC_MAX_BODY` | `4194304` | request body limit (bytes) |
| `SYMBOLIC_LOG` | `1` | one-line request log to stdout |

Response headers `X-Symbolic-In-Tokens`, `X-Symbolic-Out-Tokens`,
`X-Symbolic-Ops`, `X-Symbolic-Format`, `X-Symbolic-Strategy`,
`X-Symbolic-Warnings` expose what happened. `GET /stats` aggregates them.
Token counts are **approximations** (`chars / 4`), not tokenizer output — they
exist to show the input/output ratio, not to bill anything.

---

## Safety

- Binds to localhost by default; no outbound requests, no model calls.
- Paths are validated: absolute paths, `~`, drive letters, `..` traversal, NULs
  and empty segments are rejected before any tool call is built.
- Shell fallbacks never interpolate raw paths or content into the command string:
  the payload is base64-encoded JSON passed to a fixed Python driver, and plain
  `rm`/`mv` paths are single-quote escaped.
- Body size is capped; malformed JSON gets a 400 in OpenAI error shape.
- The agentic loop is finite (terminal reply after tool results).

---

## Limitations

- No semantic understanding, no code generation, no conflict resolution.
- Binary diffs are rejected with a warning.
- All paths must be relative to the harness working directory.
- A whole-file payload needs an explicit path header; otherwise it is treated as
  an ambiguous request.
- A pure insertion with zero context needs either the `patch` tool or the `bash`
  fallback (which relies on `python3` being available in the harness shell).
- The service does not keep file history; `undo` requires the reverse diff.

---

## Layout

```
src/
  config.js        env configuration
  normalize.js     messy-whitespace normalization
  diff-parser.js   multi-format diff -> internal ops
  intents.js       simple NL commands
  tool-adapter.js  ops -> schema-adapted tool_calls
  respond.js       turn decision, loop termination, token accounting
  server.js        HTTP + OpenAI SSE protocol
test/              37 node:test tests
examples/          opencode configs, sample diffs, curl smoke test
scripts/demo.js    offline parse + token demo
```

## License

MIT
