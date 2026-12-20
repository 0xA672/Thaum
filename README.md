# Thaum

A deterministic, **zero-model** endpoint for AI-coding harnesses. It accepts a
diff (or a short imperative command) inside an ordinary chat message and answers
with **harness tool calls** — exactly the shape a real LLM would emit — instead
of generated prose. The harness executes those calls.

Built for `opencode v2` (`@opencode/ai/providers/openai-compatible`), and also
speaks the OpenAI **Responses** API (`/v1/responses`, used by Codex CLI and newer
SDKs), the Anthropic **Messages** API (`/v1/messages`), and **MCP** over stdio.
The tool layer adapts to whatever tools the harness actually sends.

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

### The covenant

Every response is a claim about bytes, not a sample: **deterministic** (the same
input yields the same output), **explainable** (normalization emits a derivation,
anchoring emits a certificate), **checkable** (`git apply --check` conformance,
exact content hashes, a tamper-evident journal), and **reversible** (`reverse`,
`undo`, `recover`). Where a claim cannot be proved, the service says so — `stale`,
`unique: false`, `unknown` — instead of guessing.

What it adds beyond a plain patch translator:

- **content anchoring** — hunks are validated against the file text already in
  the harness's `read` tool results, and drifted edits are rebuilt from real bytes;
- **pathless hunks are located, not dropped** — a `@@` block pasted without
  `--- a/x` / `+++ b/x` is found by its own removed/context lines: one match is
  applied, several become a question, none is reported;
- **it asks instead of guessing** — with an ambiguous patch (or a `replace` that
  hits the same line five times) the service calls the harness's ask tool
  (opencode v2's `question`) and applies whichever file or occurrence you pick;
- **repair turns** — a failed edit triggers a read, a re-anchor, and one corrected
  edit instead of a terminal bail-out;
- **optional verification** — after applying, read the files back and confirm the
  new text actually landed;
- **safe application** — `add` never clobbers, EOL/BOM are preserved, symlink
  escapes are refused, writes are atomic and journaled, and re-sent diffs are
  detected as already applied instead of failing;
- **durable undo** — a bounded ring of confirmed patches, a segmented,
  hash-chained journal with content-addressed backups, `thaum undo`, and a
  `thaum recover` that refuses to overwrite newer work;
- **content-level safety** — sensitive paths, credential-shaped added lines, and
  effect-based shell policy (`shell-effects`) instead of a regex denylist;
- **a deterministic review mode** — `symbolic-review` lints the diff without
  inventing anything;
- **language profiles as data** — comment/string/bracket facts per language, so
  the review lint and token-level re-anchoring stop guessing;
- **local metrics and a learn loop** — verdicts become quantized, hash-chained
  counts; `thaum learn` proposes config changes that a human signs;
- **a CLI and an MCP server** that reuse the same core.

---

## Quick start

```bash
cd Thaum
npm install         # shell-effects (MIT) + typescript for the build
npm run build       # tsc -> dist/
npm start           # build + serve on http://127.0.0.1:44088/v1
# [symbolic] Thaum 1.5.0 listening on http://127.0.0.1:44088/v1

curl http://127.0.0.1:44088/health
npm test            # builds, then 516 node:test tests against dist/
npm run typecheck:strict   # the typed core, with `strict` on
npm run demo        # offline parse + token accounting demo
bash examples/requests.sh
```

Node.js >= 20. One runtime dependency:
[`shell-effects`](https://www.npmjs.com/package/shell-effects), which statically
reports the files a shell command reads, writes and deletes. It parses; it never
executes anything. The source is TypeScript; `dist/` is what ships and runs.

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
        "baseURL": "http://127.0.0.1:44088/v1",
        "apiKey": "symbolic-local"
      },
      "models": {
        "symbolic-edit": {
          "modelID": "symbolic-edit",
          "name": "Symbolic Edit (tool calls)",
          "capabilities": { "tools": true, "input": ["text"], "output": ["text"] },
          "limit": { "context": 120115099, "output": 8192 }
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

## Connect pi

[pi](https://pi.dev) (`@earendil-works/pi-coding-agent`) speaks OpenAI Chat
Completions, OpenAI Responses and Anthropic Messages through `pi-ai`, so it can
point at this service directly. Register it as an `openai-completions` provider
in `models.json`:

```json
{
  "$schema": "https://pi.dev/schemas/models.schema.json",
  "providers": {
    "symbolic": {
      "baseUrl": "http://127.0.0.1:44088/v1",
      "api": "openai-completions",
      "apiKey": "symbolic-local",
      "models": [
        {
          "id": "symbolic-edit",
          "name": "Symbolic Edit (tool calls)",
          "reasoning": true,
          "input": ["text"],
          "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
          "contextWindow": 120115099,
          "maxTokens": 8192
        }
      ]
    }
  }
}
```

`"api": "responses"` (OpenAI Responses) and `"api": "anthropic-messages"` both
work too; the thinking block arrives in whichever shape that API uses.

pi lowers a thinking level into one of five request shapes depending on the
provider it is talking to, and all of them are accepted: `reasoning_effort`
(OpenAI), `reasoning.effort` (OpenRouter), `thinking.type` (DeepSeek, z.ai),
`enable_thinking` (Qwen) and `chat_template_kwargs.enable_thinking`. pi's own
levels map as follows:

| pi level | here | what you get |
| --- | --- | --- |
| `off` | `off` | no thinking block at all; every pass `low` keeps still runs |
| `minimal`, `low` | `low` | a block only when the engine had to decide something |
| `medium` | `medium` | the work narrated |
| `high`, `xhigh`, `max` | `high` | the dial and the budget added |

`off` is deliberately not folded into `low`: the gates are identical, but a
client that asked for no reasoning is never handed any.

On the way back, pi reads the first non-empty of its reasoning fields and turns
it into `thinking` deltas — this service sends `reasoning_content` (and
`reasoning` with the same text), so the block lands in the thinking pane.
pi streams by default and requires a `finish_reason`, which every streamed
answer carries; `stream_options.include_usage` is honoured, with the thinking
charged as reasoning tokens.

`settings.apiKey` can be any non-empty string. To actually enforce it, start the
service with the same value in its environment (comparison is timing-safe):

```bash
SYMBOLIC_API_KEY=symbolic-local node src/cli.js serve
```

Unauthenticated requests then get `401`. Without that variable the service
accepts any credential (it binds to localhost by default).

### Codex CLI / OpenAI Responses clients

```bash
# point the client at the same origin; Thaum handles POST /v1/responses
codex --oss --local-provider thaum --model symbolic-edit
```

`input` strings, message items, `function_call` items and
`function_call_output` items are all understood, and the reply is returned as
`function_call` output items. Streaming emits the named
`response.created` / `response.output_item.*` / `response.completed` events.

### Anthropic-style clients

`POST /v1/messages` accepts `system`, `tool_use` / `tool_result` content blocks
and `input_schema` tools, and answers with `tool_use` content and
`stop_reason: "tool_use"`. Streaming emits `message_start` … `message_stop`.

### MCP

```bash
node src/mcp.js      # newline-delimited JSON-RPC 2.0 on stdio
```

Exposes `apply_diff`, `normalize_diff`, `review_diff`, `verify_diff`, `undo` and
`explain`, each carrying MCP annotations (`readOnlyHint` / `destructiveHint`) so
clients can auto-approve the read-only ones. `apply_diff` returns the planned tool
calls and the canonical patch; pass `write: true` (plus `root`, and optionally
`dryRun` / `force`) to apply it, in which case it is reviewed first and a failing
review comes back as `isError`. A diff that carries no paths is located by its
content under `root`; when several files match, the call returns
`{ambiguous: true, needsAnswer: true, candidates: [...]}` (not an error) so the
client can ask its user and call again with `pick: ["src/a.js"]`. The process
exits when stdin closes, so `npx thaum-mcp` does not hang in a pipeline. This
works from Claude Desktop, opencode, or any other MCP client.

---

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/v1/chat/completions` (also `/chat/completions`) | main chat-shaped endpoint |
| `POST` | `/v1/responses` (also `/responses`) | OpenAI Responses API dialect |
| `POST` | `/v1/messages` (also `/messages`) | Anthropic Messages dialect |
| `POST` | `/parse` (also `/v1/parse`) | debug: `{text, tools?, explain?}` → normalized text, ops, planned calls, warnings, decisions |
| `POST` | `/semantic` (also `/v1/semantic`) | debug: `{text, session_id?}` → unified `SemanticFrame` plus the session's folded dialogue state |
| `POST` | `/reverse` (also `/v1/reverse`) | compute the reverse patch for `{text}` or `{ops}` |
| `POST` | `/review` (also `/v1/review`) | deterministic lint of `{text}` or `{ops}` |
| `POST` | `/undo` (also `/v1/undo`) | reverse of the last confirmed patch |
| `POST` | `/context` (also `/v1/context`) | token accounting for `{messages}` / `{text}` / `{tokens}`: used, limit, percent, remaining, memory |
| `GET` | `/v1/models`, `/models` | OpenAI model list, with `limit` and `capabilities.reasoning` |
| `GET` | `/v1/models/{id}` | one model, or `404` |
| `GET` | `/health` | liveness + version |
| `GET` | `/healthz`, `/readyz` | liveness / readiness probes |
| `GET` | `/stats` | cumulative counters (persisted when `SYMBOLIC_STATS_FILE` is set) |
| `GET` | `/state` (also `/v1/state`) | snapshot of every in-memory state machine (`?session=<id>`) |
| `POST` | `/state` | the same snapshot with `{session_id}` in the body |
| `GET` | `/ui` | self-contained local dashboard polling `/health`, `/stats`, `/state`, `/v1/models` |
| `GET` | `/metrics` | Prometheus text exposition |
| `GET` | `/` | service info |

`POST` bodies must be `application/json` (or `+json`); anything else gets `415`.
Malformed JSON gets `400` in OpenAI error shape, with `error.param: null`.

### Response shape

Non-streaming:

```json
{
  "id": "chatcmpl-...",
  "object": "chat.completion",
  "model": "symbolic-edit",
  "service_tier": "default",
  "choices": [{
    "index": 0,
    "message": {
      "role": "assistant",
      "content": null,
      "refusal": null,
      "annotations": [],
      "tool_calls": [{
        "id": "call_...",
        "type": "function",
        "function": { "name": "edit", "arguments": "{\"path\":...}" }
      }]
    },
    "logprobs": null,
    "finish_reason": "tool_calls"
  }],
  "usage": {
    "prompt_tokens": 2841,
    "completion_tokens": 96,
    "total_tokens": 2937,
    "prompt_tokens_details": { "cached_tokens": 0 },
    "completion_tokens_details": { "reasoning_tokens": 0 }
  }
}
```

Streaming (`"stream": true`): `text/event-stream` with `chat.completion.chunk`
frames carrying `delta.tool_calls` (name first, then incremental JSON
`arguments`), a `finish_reason: "tool_calls"` frame, an optional `usage` frame
when `stream_options.include_usage` is set, and `data: [DONE]`.

When the harness sends tool results for the current turn, the service replies
with a short terminal text and `finish_reason: "stop"` — the agentic loop
terminates instead of re-applying the same diff forever. The report is literal
and per-file:

```
Applied 3 changes across 2 files.
  src/app.js                            2 edits
  test/app.test.js                      1 edit
```

`Applied …` only appears when that many mutating calls actually succeeded. When
one failed, the reply names the file, the reason and the next step
(`Nothing was applied: the edit on src/app.js failed because the removed lines
(oldString) are not in the file. / Next: re-read the file and re-send that
region with more context.`). Warnings follow under `Notes:` (six shown; the rest
are on `X-Symbolic-Warning-Details`), so a human sees them in the TUI.

Every response also carries the numbers a TUI draws in its footer:

| Header | Meaning |
| --- | --- |
| `X-Symbolic-Context-Used` / `-Limit` / `-Percent` / `-Remaining` | this turn's prompt tokens against the model's budget |
| `X-Symbolic-Context-Source` / `-Accuracy` / `-Advertised` | where the budget came from, how the count was obtained, and the provider's own claim |
| `X-Symbolic-Max-Output` | the output budget |
| `X-Symbolic-Variant` | which effort dial produced the answer |
| `X-Symbolic-In-Tokens` / `-Out-Tokens` | measured tokens (cl100k_base when vendored, else chars/4) |
| `X-Symbolic-Ops`, `-Format`, `-Phase`, `-Strategy`, `-Cache`, `-Warnings`, `-Warning-Details`, `-Receipts` | what the engine did; `-Phase` is the explicit lifecycle phase (`plan`, `ask`, `verify`, `repair`, `settle`, `intent`, `undo`, …) |

The hidden state machines are visible too: `GET /state` returns one snapshot of
the turned phase, folded dialogue state, pending questions with their lifecycle
state (`open`/`answered`/`dismissed`/`expired`), session memory, the
confirmed-patch ring (`planned`/`confirmed`), the Responses session cache and the
metrics ledger. `thaum state [--session <id>] [--json]` prints the same snapshot
from the CLI, and `GET /ui` serves a local dashboard that renders it live.

Requests with `tool_choice: "none"`, no `tools`, or the `symbolic-echo` model
never emit tool calls (that also covers opencode's title/summary side requests).

---

## Accepted diff formats

| Format | Recognized by | Example |
| --- | --- | --- |
| git / unified diff | `diff --git`, `--- a/…`, `+++ b/…`, `@@ -a,b +c,d @@` | [`examples/messy-diff.txt`](examples/messy-diff.txt) |
| `*** Begin Patch` (apply_patch / opencode `patch`) | `*** Begin Patch`, `*** Add/Update/Delete File`, `*** Move to` | [`examples/begin-patch.txt`](examples/begin-patch.txt) |
| Aider SEARCH/REPLACE | `<<<<<<< SEARCH` … `=======` … `>>>>>>> REPLACE` | [`examples/search-replace.txt`](examples/search-replace.txt) |
| Loose `+`/`-` block | a `File: path` header plus `+`/`-` lines, no hunk header | `File: src/x.js` then `-old` `+new` |
| Headless hunk | `@@ -a,b +c,d @@` and a body, **no** file header | located by its content — see below |
| Bare hunk body | only `+` / `-` lines (context lines optional), no `@@`, no line numbers | located by its content — see below |
| Whole-file payload | `File: path` / bare path line + fenced content or heredoc | → `write` tool |
| Natural language | short imperative commands | see below |

Also handled: `/dev/null` add/delete, `new file mode`, `deleted file mode`,
`rename from/to`, `Index:`, `\ No newline at end of file`, quoted paths,
`a/` `b/` prefixes, timestamps after a tab in `---` lines, mode changes (recorded
and surfaced by the reviewer), and multiple hunks. Exactly adjacent hunks are
merged into a single `edit` call.

### Messy whitespace

Chat/email pastes are noisy. The normalizer removes:

- CRLF, BOM, zero-width characters, NBSP/full-width spaces in leading indentation,
- a trailing harness message reference (`@N@`, which opencode appends to every
  user turn) so it never breaks whole-message checks like greetings or arithmetic,
- Markdown fences (```diff, ~~~), `-----BEGIN PATCH-----` / `<diff>` wrappers,
- `> ` quote prefixes, `│ ` gutters, `12 | ` line-number gutters,
- uniform extra indentation (e.g. a whole diff indented inside a list),
- trailing whitespace on header lines and, by default, on diff body lines
  (the most common cause of `oldString` not matching).

Leading indentation **inside** added/removed/context lines is preserved verbatim.
Set `SYMBOLIC_KEEP_TRAILING_WS=1` for byte-exact trailing whitespace.

Normalization is a small term-rewriting system (`src/rewrite.js`): each pass is a
rule with a name, a priority, an optional precondition and a provenance note.
Rules run to a fixed point, and `stats.rewrites` records the derivation
(`strip-quote-gutter`, `trim-body-whitespace`, …), so `--explain` shows what
happened. Projects can add rules as data in `thaum.json`:

```json
{ "rules": [{ "name": "slack-house-style", "match": "^-  ", "replace": "- ", "priority": 200 }] }
```

Normalization is honest about what it changed: it reports the 1-based line
numbers where trailing whitespace was removed, distinguishes a
"whitespace-only" no-op from an "empty" one, and NFC-normalizes paths (so a
decomposed-accent path cannot silently target a different file on macOS) and
warns about case-colliding paths in one patch. It is also idempotent:
`normalize(normalize(x)) === normalize(x)`, enforced by tests over a messy corpus.

Unrecognized prose around the diff ("Sure, here is the patch:") is ignored.

---

## A hunk with no path

People paste one `@@` block out of a code review, an email or a trimmed
`git diff`, so the file header is often gone. That hunk is **not dropped**: its
removed and context lines are used as a probe against the repository.

| Probe outcome | Behaviour |
| --- | --- |
| exactly one file contains it | the op is bound to that file, and the edit is emitted (the `@@` line number is still used as an anchoring prior) |
| several files contain it | **a question**, never a coin flip |
| no file contains it | an honest "I could not locate the change target" — plus the reason |
| the probe is too short (`}`, `return;`) | refused with advice: add context, or a `File: <path>` header |

Hunks whose siblings are unambiguous pin each other, so a multi-hunk paste
usually resolves without asking — one paste normally edits one file. Hunks from
several files resolve independently and are grouped per file. The same machinery
resolves `replace` commands that name no file, a directory or a glob.

The search is bounded by counts, never by a timer, so it stays deterministic:
`node_modules`, `dist`, `vendor`, `.git`, caches and the `.thaum` journal are
skipped, `.gitignore` is honoured (a small subset: `!`, `/`, `dir/`, `*`, `**`,
`?`, `[...]`, last match wins), binary files are sniffed out, and at most
`SYMBOLIC_REPO_SEARCH_MAX_FILES` files / `SYMBOLIC_REPO_SEARCH_MAX_BYTES` are
read. A walk that stops at its budget says so in the warnings.

### A body with no `@@` at all

People also paste just the changed lines — `+` / `-` only, no `@@` header, no
line numbers, sometimes with context lines that kept their leading space:

```diff
 keep();
-const timeout = 60;
+const timeout = 30;
```

That is a first-class input. With no line numbers there is nothing to anchor on,
so the *removed and context lines are the probe*, exactly as above. Context lines
are kept (they make the probe sharper and the edit narrower), a blank line
separates blocks instead of becoming context, and trailing prose ends the paste.
A body of nothing but `-` lines is accepted as a deletion, but only when the
whole payload looks like a body — prose that happens to start with `- ` stays
prose.

**Without context a body can be read two ways**, and the difference matters:

```diff
-const a = 1;      one edit replacing two adjacent lines,
+const a = 10;     or two separate edits
-const b = 2;
+const b = 20;
```

Both readings are probed against the repository and the **file decides**: if the
joined block exists (once), that is the edit; if only the individual lines exist,
each becomes its own edit. Both readings matching the same single file resolves
to the literal joined one, with a note explaining the ambiguity and how many
edits the other reading implied. Nothing is guessed: if neither reading matches,
the answer is "I could not locate the change target".

### Asking

The question is emitted as a tool call to whatever ask tool the harness exposes —
opencode v2's **`question`** is the first-class case, and
`ask` / `ask_user` / `ask_followup_question` / `request_user_input` / `clarify` /
`elicit` are recognised too — using that tool's own schema:

```json
{"questions":[{"question":"Which file should I edit? 2 files contain that change.",
               "header":"Which file",
               "options":[{"label":"src/a.js","description":"1 match · line 1"},
                          {"label":"src/b.js","description":"1 match · line 1"}],
               "multiple":true}]}
```

The answer comes back as `User has answered your questions: "…"="src/b.js"` and
the **same turn** emits the edit for that file, so the loop costs one extra round
trip and never re-reads the diff. A dismissal (`cancelled`, `rejected`,
`Unanswered`) applies nothing. Nothing is lost if the user answers in prose
(`2`, `src/b.js`, `all`) — numbers, paths and "all" are all understood.

Three kinds of question exist:

- **which file** — the same text lives in several files;
- **which occurrence** — a plain `replace` hits one line several times in one
  file (a diff needs no question here: its `@@` line number disambiguates);
- **apply everywhere?** — a `replace all` that would touch more than
  `SYMBOLIC_REPLACE_ALL_CONFIRM_ABOVE` files.

If the harness has no ask tool at all, the question is asked as a numbered list
in the reply, and the answer is remembered so the next turn (a plain user
message) can resolve it exactly the same way. Questions are kept in memory per
ask-call id with a 30-minute expiry; when that memory is gone (a restart) the
pending question is rebuilt by re-parsing the payload and re-running the same
deterministic resolution. A recognisable command always wins over a stale
pending question, so `replace all …` typed later is never read as the answer
"all".

To keep the terminal honest, an ask call is bookkeeping, not a mutation: it never
counts towards `Applied N change(s)`.

---

## Simple natural-language requests

| You type | What it emits |
| --- | --- |
| `create file src/x.js with content: …` (or content on following lines) | `write` |
| `delete file src/x.js` | `patch` delete / `bash rm` |
| `rename src/a.js to src/b.js` | `patch` move / `bash mv` |
| `replace "old" with "new" in src/x.js` | `edit` |
| `replace all "old" with "new" in src/x.js` | `edit(..., replaceAll: true)` |
| `replace "old" with "new"` (no target) | located across the repo: one match → `edit`, several → **asked** |
| `replace all "old" with "new"` | `edit(..., replaceAll)` in every file that contains it (asked first past 10 files) |
| `replace every occurrence of "old" with "new" in src/**/*.ts` | glob-scoped `replace all` |
| `change all "old" to "new" in src/parser/` | directory-scoped `replace all` |
| `replace "old" -> "new" everywhere` | repo-scoped `replace` |
| `read src/app.js` | `read` |
| `read src/app.js lines 10-20` | `read` with `offset`/`limit` when the tool schema accepts them |
| `append "tail();" to src/app.js` / `append to src/app.js with content: …` | `edit`/`patch` end-of-file append |
| `grep for "timeout: 60" in src/` | `grep` with `path`; a glob target or `include *.ts` becomes `include` |
| `help <topic>` | the matching help section instead of the whole panel |
| `read it` / `read that file` / `读刚才那个` | resolves the last target from the dialogue state, then `read` |
| `run npm test` | `bash` |
| `git status` / `jj status` / `repo status` | VCS-aware reply for the detected Git or jj repository (never runs `git` blindly in a jj checkout) |
| `list src/**/*.ts` / `grep for TODO` | `glob` / `grep` |
| `ls src` / `list directory src` | `ls` (or `read` when the harness has no ls tool) |
| `fetch https://example.com as markdown` | `webfetch` when exposed by the harness |
| `web search for symbolic diff` | `websearch` when exposed by the harness |
| `todo write tests; update docs` | `todowrite` with a pending todo list |
| `delete file src/x.js` / `rename src/a.js to src/b.js` | asks for confirmation through `question` when available, then delete/move |
| `ping`, `help` | short text reply |
| `undo` | inverse of the last confirmed patch (persisted when `historyFile` is set); a patch that only partly landed is undone only where it landed |
| `undo the last 3 edits` / `undo 3` | inverse of the last N confirmed patches, newest first (N ≤ 10) |
| `revert src/app.js` | inverse of the most recent confirmed patch that touched that path |
| `memory` / `what do you remember` | what this conversation's memory holds |
| `compact memory` | prune expired one-off notes and superseded entries, and report what went |
| `context` / `status` | this conversation's token budget plus the detected repository state (Git/jj branch, dirty count) |
| `explain this code`, `why …?` | honest "I'm not a reasoning model" text |
| `read /tmp/p.diff and apply the patch from the output` | waits for the tool result, then applies the diff it contains |
| `apply` / `go ahead` with the diff in an earlier turn | finds it (user message or assistant fenced block) and applies it |

Anything ambiguous gets a compact clarification — never invented code.

### Semantic IR, dialogue state and repository awareness

Every turn is also mapped into a typed `SemanticFrame` (`src/semantic.ts`):
`intent`, `entities` (paths, scopes, commands, URLs, patterns, text),
`constraints` (replace-all, scope, exclusions such as "do not touch tests"),
`references` (demonstratives, "刚才那个", ordinals), `discourse`, and
`confidence` evidence marked `explicit`, `derived` or `hypothesis`. The frame
travels in `decision.meta.semantic` and can be inspected with `POST /semantic`.

Dialogue state (`src/dialogue.ts`) is event-sourced: each turn appends an
immutable event to a bounded per-session log, and the state is a pure fold over
that log — no mutable counter to desync. Simple anaphoric commands (`read it`,
`read that file`, `读刚才那个`, `replace ... in it`) resolve against the last
target in that state; ambiguous references stay unresolved instead of guessing.
The state also tracks the last intent, outcome, touched targets and the open
question's options.

Repository awareness (`src/vcs.ts`) detects Git or jj from `.git`/`.jj` markers
(preferring jj in a colocated checkout), reads the current branch/bookmark and
reports changed-file counts from the available CLI, with filesystem fallbacks.
`git status`, `jj status`, `repo status` and `context` reply with that state
instead of assuming Git.

Harness tools are used when the request exposes them: opencode's `question`
ambiguity/confirmation flow, `webfetch`, `websearch`, `todowrite`, `glob`/`find`,
`ls`/`list`, `read` directory fallback, Pi's `edit` array schema
(`{path, edits:[{oldText,newText}]}`), background `bash`/`powershell`, and
destructive delete/move confirmation via `question`.

---

## Effort variants

opencode v2 selects a variant as part of the model reference
(`symbolic/symbolic-edit#high`) and lowers that variant into the provider
request: the variant's `headers` and `body` are merged into the call, and a
reasoning-capable model also gets `reasoning_effort`. So a variant can reach
this service five ways, and all five are understood — most explicit first:

| Source | Example |
| --- | --- |
| the `#suffix` on `model` | `{"model": "symbolic/symbolic-edit#high"}` |
| `X-Symbolic-Variant` header | `X-Symbolic-Variant: low` |
| `variant` body field | `{"variant": "medium"}` |
| `reasoning.effort`, `thinking.type`, `enable_thinking`, `chat_template_kwargs` | the shapes pi lowers an effort into (see [Connect pi](#connect-pi)) |
| `reasoning_effort` body field | `{"reasoning_effort": "low"}` |
| `SYMBOLIC_VARIANT` / `thaum.json` | the default when the request is silent |

`low`, `medium` and `high` are the built-ins; `max`/`deep`/`heavy`/`xhigh` map to
`high`, `fast`/`cheap`/`minimal` to `low`, `default` to `medium`. **An unknown
name ranks high, never low** — a harness inventing a level must not silently
lose capability.

`off` (pi's "do not think" level) is its own level: it keeps every capability of
`low` and emits no thinking block at all, so a client that asked for no
reasoning is never handed any.

The rule the gates follow is the one that matters: a low variant has everything
a high one has, minus the work whose cost can be felt.

| Capability | low | medium | high |
| --- | --- | --- | --- |
| diff parsing, anchoring, repair, tool-call planning | ✓ | ✓ | ✓ |
| repository search for a pathless hunk | ✓ | ✓ | ✓ |
| session memory + undo | ✓ | ✓ | ✓ |
| automatic read-back verify turn | | ✓ | ✓ |
| probe every reading of a bare body (extra pass) | | | ✓ |
| memory compaction sweep | | | ✓ |

To make the TUI offer the levels, let the model advertise them (this is also what
`GET /v1/models` returns) and give each variant a body field:

```json
{
  "providers": {
    "symbolic": {
      "models": {
        "symbolic-edit": {
          "capabilities": { "reasoning": { "supported": true, "effort": ["low", "medium", "high"] } },
          "variants": [
            { "id": "low", "body": { "variant": "low" } },
            { "id": "medium", "body": { "variant": "medium" } },
            { "id": "high", "body": { "variant": "high" } }
          ]
        }
      }
    }
  }
}
```

The chosen variant is echoed on every response as `X-Symbolic-Variant`.

---

## Thinking blocks

opencode v2 renders a thinking block for reasoning-capable models. A deterministic
engine can fill one honestly: every sentence restates something the engine
actually did — the format it recognised, the receipt on each hunk, the question
it asked, the refusal it issued, the passes the dial enabled. Nothing is
invented, so the block never claims reasoning that did not happen.

| Dialect | Where the block lives |
| --- | --- |
| chat completions | `choices[0].message.reasoning_content` (also under `reasoning`); streamed as `delta.reasoning_content` in the first chunk |
| Responses | an `output` item `{"type":"reasoning","summary":[{"type":"summary_text","text":…}]}` ahead of the answer, plus `response.reasoning_summary_text.delta` / `.done` when streaming; `reasoning.effort` names the dial |
| Anthropic Messages | a leading `{"type":"thinking","thinking":…}` content block, streamed as `thinking_delta`. No `signature` is fabricated — this is not a signed extended-thinking turn |

How much it says follows the variant:

- **low** — only what a human needs in order to trust the answer: an ambiguity,
  a stale-hunk repair, a refusal. A clean anchor is work, not a thought.
- **medium** — narrates the work: what came in, how it anchored, what it asked,
  what it emitted.
- **high** — adds which passes the dial enabled and what the transcript costs,
  with the budget's provenance.
- a turn with nothing to say (a plain reply, no ops, no question) gets **no
  block at all**, at every level.

The same one-hunk diff, at `medium` and at `high`:

```
A unified diff arrived with 1 hunk. 1 tool call goes out (edit).
```

```
A unified diff arrived with 1 hunk. 1 tool call goes out (edit). The dial is
high, so the read-back verify turn, the second content probe for a bare body
and the memory compaction sweep are on; the extra work is only where it can
change the answer. The transcript is 56 of 120,115,099 tokens (0%) against the
default window, with the input counted here. None of this is a guess: each line
comes from the parse, the anchor receipts or the journal.
```

The block's tokens are counted and reported as reasoning tokens
(`completion_tokens_details.reasoning_tokens` in chat,
`output_tokens_details.reasoning_tokens` in Responses), so a TUI can show what
the thinking cost instead of billing it as invisible.

---

## Context accounting

opencode does not invent the "12,725 tokens · 6% used" number in its footer. The
numerator is the provider's own `usage` from the last response; the denominator
is the model's `limit.context` from the catalog (models.dev for published
models, or the `limit` block in the user's own `opencode.json` for a custom
provider). A provider that reports zeros or omits `limit` leaves the TUI
guessing — which is what this service used to do.

Now it reports all of it:

- `usage.prompt_tokens` / `completion_tokens` are measured per turn
  (cl100k_base when vendored, chars/4 otherwise), not zero;
- `GET /v1/models` returns `limit: {context, output}` and
  `capabilities.reasoning.effort`, the same shape a catalog entry uses;
- `POST /v1/context` answers "how full is this conversation" without a model
  call: `{messages}` or `{text}` or `{tokens}`, plus `used`, `limit`, `percent`,
  `remaining`, `output`, and the memory summary;
- every response carries `X-Symbolic-Context-Used/-Limit/-Percent/-Remaining`.

The numbers travel with their provenance, because a budget is a claim by someone
and a token count is a measurement of something:

| Field | Meaning |
| --- | --- |
| `source: provider-metadata \| user-config \| fallback` | which authority set the denominator |
| `accuracy: exact \| estimated \| unknown` | whether `used` is the provider's own count, a count Thaum made, or neither |
| `advertisedLimit` / `configuredLimit` | the provider's claim and the user's override, kept apart from the limit actually divided by |
| `X-Symbolic-Context-Source` / `-Accuracy` / `-Advertised` | the same three as headers |

An explicit setting wins over an advertised one, and a fallback is **never**
reported as if a user had chosen it: `contextWindowExplicit` marks whether
`SYMBOLIC_CONTEXT_WINDOW` was actually set, so the default 120,115,099 reports as
`fallback`. `POST /v1/context` labels a caller-supplied `tokens` as `exact` and
its own count as `estimated` (cl100k_base is exact for OpenAI-family tokenizers
and an estimate for anything else). `thaum context` prints the compact line plus
the provenance line.

Defaults are `SYMBOLIC_CONTEXT_WINDOW=120115099` (≈120.1M tokens) and
`SYMBOLIC_MAX_OUTPUT=8192`; a request may override the window with
`X-Symbolic-Context-Window`, and state the provider's advertised budget with
`X-Symbolic-Advertised-Context` (or `advertisedContext` in the `/v1/context`
body).

The window is enormous on purpose. A symbolic engine does not carry a model's
weights: it re-derives each turn from the message list, so a large budget costs
little more than a small one, and a transcript that never has to be truncated is
one that never loses a hunk to a context cut. The number is still reported with
its provenance — a configured 120M and a provider's advertised 128k are different
claims, and the report says which one it divided by.

---

## Session memory and compaction

A turn is rebuilt from the message list, so anything the engine concluded
locally — which file a pathless hunk was bound to, which occurrence the user
picked, that a patch landed — has to be remembered deliberately. That is what
makes `undo the last 3 edits`, `revert src/app.js` and a follow-up "do the same
in the other file" possible at all.

Memory is bounded (32 entries per session), typed (`edit`, `choice`, `note`,
`fact`), keyed by conversation (the `x-session-id` header, `session_id` in the
body, or `default`), and **local only** — nothing leaves the process, and
`SYMBOLIC_MEMORY=0` turns it off.

Compaction is a deterministic sweep, not a summary, and it explains itself:

| Rule | Effect |
| --- | --- |
| one-off (`edit`/`note`) unused for 10 minutes | dropped |
| one-off that was recalled | kept (it earned its place) |
| two entries with the same key | newest/first-used wins, the other is dropped |
| more than the cap | least-used dropped first, one-offs before conclusions |

`compact memory` runs it on demand and reports `Compacted 3 memory item(s):
2 one-off, 1 superseded; 6 kept.` High variants sweep automatically once a
session passes 24 entries; low and medium never spend the pass.

One kind of note is worth naming: a path the harness **rejected** an edit on.
That is the engine's most expensive fact — the plan was wrong once — so a later
turn that touches the same path reads the file first instead of repeating the
blind attempt. The note is scoped to the conversation that produced it: a
rejection in one conversation is not a reason to re-read that path in another
that merely shares the same default session key.

---

## Content anchoring

The harness's `read` tool results already contain the current file text, so hunks
are checked against real bytes instead of applied blind:

| Tier | Meaning | Behaviour |
| --- | --- | --- |
| exact, once | the edit will land | sent unchanged |
| loose / collapsed, once | whitespace or indentation drifted | `oldString`/`newString` rebuilt from the file's bytes (read results with `12: text` or `12\ttext` gutters are unwrapped) |
| unified, once | tokens match, formatting differs | rebuilt from the file's bytes using the token lexer; string literals stay rigid |
| fuzzy, once | only non-whitespace characters match (`SYMBOLIC_REANCHOR_FUZZY=1`) | rebuilt from the file, always warns |
| none, `newString` present | already applied | the hunk is skipped, so re-sending a diff is safe |
| none | the diff is stale | a `stale hunk` warning; the edit is still sent so the harness can decide |
| more than once | ambiguous | context is grown from the file until the anchor is unique; if it cannot be, the original edit is kept and a warning is emitted |

Context growth is **scope-aware**, following the backward-slicing result that
the enclosing scope is a better context granule than raw line counts. After
uniform padding up to `maxContext` (default 8) fails to make a hunk unique, the
anchor grows to the enclosing declaration — the nearest preceding line at a
strictly smaller indentation — and then to the rest of that block, still
requiring the candidate to appear exactly once in the file. Ambiguity is never
traded away for a bigger context: if neither phase proves uniqueness, the hunk
is reported as ambiguous and (when an `ask` tool exists) put to the user.

A read result that looks truncated (`... [truncated]`, `(N more lines)`) is never
used as an anchor. Re-anchoring never guesses content: added lines are re-indented
relative to the removed/context line they replace, and every other byte comes
from the file. `*** End of File` hunks with no context become an anchored append
on the file's last line.

If an edit still fails and the harness exposes a `read` tool, the service emits a
repair read (`sym_repair_read_*`), then exactly one corrected edit
(`sym_repair_*`). Permission and missing-file failures are not "repaired" — they
are reported with a distinct message. A failure followed by a successful edit on
the same path counts as resolved.

`SYMBOLIC_VERIFY=1` adds a verify turn: the service reads the touched paths
(`sym_verify_read_*`) and checks exactly — `newString` present exactly once and
the old region gone — then either replies `Verified N change(s).` or emits one
corrective edit (`sym_fix_*`).

---

Every anchored hunk carries a receipt: `{tier, pad, anchorSha, unique}`.
`pad` is how many context lines were added before the anchor became unique, and
`anchorSha` is a digest of the exact anchor bytes. Receipts are returned on
the response (`X-Symbolic-Receipts` counts them; `/parse` returns the list), so a
caller can check that no edit rests on an ambiguous or stale anchor.

### Proof-carrying certificates

Borrowing the proof-carrying-code idea (and its 2025 neuro-symbolic form), every
emitted plan also carries **patch certificates** in `meta.certificates`, with the
plan digest in `X-Symbolic-Certificate-Digest` and the count in
`X-Symbolic-Certificates`. One certificate per operation binds:

- the target path and operation kind;
- the **edit rule** of each hunk — `insert`, `delete`, `replace`, `mixed` or `noop`
  (the explicit edit-rule taxonomy from EditLord/ICML 2025 and PATCH/TOSEM 2025);
- the `sha256` of the exact `oldString` and `newString` the harness will receive;
- the **anchor proof**: tier, whether uniqueness was proved against the read bytes,
  context pad, and drift from the `@@` prior — or `null` when no proof exists.

Each certificate ends with `sha256` over its canonical body. Import
`verifyCertificate` / `verifyCertificates` from `src/certificate.ts` (built to
`dist/src/certificate.js`) to re-hash a plan without trusting the engine's prose:
change one byte of a hunk, a path or an anchor claim, and the hash no longer
matches. The thinking block states the same facts, so the proof and the
narration come from one source.

### Research map

| Mechanism | Research basis | Where it lands |
| --- | --- | --- |
| Proof-carrying patch certificates | Proof-Carrying Neuro-Symbolic Code (arXiv:2504.12031, 2025); proof-carrying code | `src/certificate.ts`, `meta.certificates`, `X-Symbolic-Certificate-*` |
| Scope-aware anchor context | Holloway & Elenberg, *On the Role of Context Granularity in LLM-Driven Program Repair* (NeurIPS 2024 workshop) | `reanchorHunk` scope phase in `src/anchors.ts` |
| Explicit edit-rule taxonomy | EditLord (ICML 2025); PATCH (TOSEM 2025) | `classifyEditRule` in `src/certificate.ts`, certificate narration |
| Harness feedback as symbolic ground truth | Maddila, *Agentic Program Repair from Test Failures at Scale* (arXiv:2507.18755, 2025): static/test feedback raised solve rate 28.5% → 42.3% | `src/feedback.ts` + repair flow in `src/respond.ts` |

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
  otherwise `bash` fallbacks (`rm`, `mv`, or a base64-encoded script for
  insertion at a hunk line number);
- a pure insertion with no context and no `patch`/`bash` tool produces a warning
  instead of a broken edit — add context lines to the diff.

Shell fallbacks default to a **Node** driver (`node -e`), since Node is
guaranteed to be present; `SYMBOLIC_SHELL_DRIVER=python3` switches to the Python
driver, and `SYMBOLIC_SHELL_FALLBACK=0` disables scripted fallbacks entirely.
Neither driver interpolates paths or content into the command string: the
payload is base64 JSON, and plain `rm`/`mv` paths are single-quote escaped.

opencode exposes `patch` only for supported GPT models; custom models receive
`edit` and `write`. Both paths are covered.

If your opencode build requires a file to be read before it can be edited, set
`SYMBOLIC_PREFLIGHT_READ=1`: the service emits `read` calls on turn one and the
actual edits on turn two, then terminates. That is an extra round trip, so it is
off by default.

### What the harness said about the call

Every tool call comes back with a verdict, and that verdict is the most valuable
signal in the whole loop — it is the difference between "I think this edit
landed" and "the file said no". The service reads it per call, and it reads it
the way the harness meant it:

| Where the verdict lives | How it is read |
| --- | --- |
| `isError` / `is_error` / `error` / `status` | believed outright; nothing in the text can override it |
| the text of an `edit` / `write` / `patch` result | read as a verdict, because that output *is* one |
| the text of a `read` / `grep` / `bash` result | **not** read as a verdict — that output is data |

That last row is the important one. A `grep` for the word "error" succeeded; it
printed the word. Only `edit`, `write` and `patch` are judged by their output,
and a `bash` call is judged by its output only when it is one of the engine's own
edit fallbacks (`rm`, `mv`, or a base64 payload) — an ordinary command is not an
edit, so `npm test` failing is not a failed edit. A call that says nothing is
`unknown`, and `unknown` is never reported as success or as failure.

What that buys:

- **The report quotes the harness.** A rejected edit reads
  `Nothing was applied: the edit on src/app.js was rejected — the harness said:
  Error: oldString not found in file.` The engine paraphrases nothing, and it
  quotes the reason only when the text actually reads like one — a payload that
  merely travelled beside an `is_error` flag is not reported as an explanation.
- **A half-failed patch is not fully confirmed.** The plan records which change
  each emitted call carries, and the harness's verdict names the call — so a
  patch of three hunks whose second one was refused is confirmed for the two
  that arrived. `undo` reverses those two and leaves the one that never
  happened alone. The pairing is recorded by the plan rather than recovered
  from the call's text, because a repair turn re-anchors the hunk against the
  real file: the same change comes back with the file's own indentation and
  context, so no text match could recognise it as the change it came from.
- **The refusal is remembered.** The rejected path goes into session memory, and
  a later turn that touches it reads the file first instead of repeating the
  blind attempt. The memory is scoped to the conversation: a rejection in one
  conversation is not a reason to re-read that path in another.
- **The refusal is counted.** Every verdict is a row in the metrics ledger
  (`tool_verdict`), counted once however many later turns quote it, and
  `thaum learn` turns those rows into proposals — see
  [Measuring our own verdicts](#measuring-our-own-verdicts).

### Request-level knobs

| Knob | Effect |
| --- | --- |
| `tool_choice: {type:"function", function:{name}}` | forces that strategy (`edit`, `patch`, `write`, `bash`) |
| `parallel_tool_calls: false` | one mutation per turn; the rest are emitted on later turns |
| `SYMBOLIC_MAX_CALLS=N` | collapses the patch into one `patch` call when N is exceeded |
| `X-Symbolic-Prefer` / `X-Symbolic-Preflight` / `X-Symbolic-Verify` / `X-Symbolic-Root` | per-request overrides of the corresponding settings |
| `SYMBOLIC_ROOT=/repo` | absolute paths inside the root are rewritten to relative paths instead of being rejected |

---

## Review mode

`symbolic-review` (also `POST /review`, `thaum review`) returns a deterministic
lint of the diff, never prose:

- context-free hunks (they need the `patch` tool or the bash fallback),
- oversized `oldString` (over 8000 chars / 120 lines),
- whitespace-only changes,
- CRLF bytes and missing EOF newline,
- mode changes,
- overlapping hunks that touch the same region,
- unbalanced brackets or an odd quote count in added lines (a truncated paste),
- many-file patches.

`thaum apply` refuses to write when the review reports errors unless `--force`
is passed.

---

## CLI

```bash
thaum serve [--port 8787] [--host 127.0.0.1]
thaum apply patch.diff [--root .] [--dry-run] [--print-diff]
                       [--prefer patch|edit|bash] [--json] [--force]
                       [--pick <path|path:line|all>]
                       [--expect-hash <path>=<sha1|absent>]...
                       [--actor <name>] [--request <label>]
thaum reverse patch.diff [--json]
thaum undo [--apply] [--root .] [--json]
thaum recover [--root .] [--force]
thaum normalize messy.txt [--explain]
thaum parse patch.diff [--explain] [--json]
thaum review patch.diff [--json]
thaum audit [--root .] [--json]
thaum replay [--root .] [--json]
thaum stats [--json]
thaum state [--session <id>] [--json]
thaum learn [--dry-run|--accept N]
thaum feedback ok|bad
thaum init
thaum --print-config
thaum --version
```

`apply` parses, reviews, plans, and writes the changes under `--root` (it refuses
paths that escape the root). A hunk pasted without a path is located by its
content first; when it matches several files the CLI lists them and stops
(exit `2`) rather than picking one, and `--pick` answers the question
(`--pick src/a.js`, `--pick src/a.js:42`, `--pick all`). `add` refuses to
overwrite an existing file unless `--force`; `write` always overwrites; `move`
refuses an existing target. The dominant EOL, any BOM and the file's permission
bits are preserved (a `0755` script stays executable, a `0600` key stays
private), a write through a symlink updates the link's target instead of
replacing the link, binary files are refused, and every write goes through a
temp file plus rename — `fsync`ed before the rename and after it — with a backup
and a journal row under `.thaum/`. `--print-diff` renders the parsed ops
as a `git apply`-able unified diff instead of writing.

A plan is only allowed to land on the bytes it was written against — optimistic
concurrency, because an agent's plan can outlive the file it describes:

- `--expect-hash src/x.ts=<sha1>` (repeatable) states the pre-image; a mismatch
  stops the whole apply with `CONFLICT`, exit `2`, and **nothing written**.
  `path=absent` is a create-only precondition, and `--force` does not override
  it. MCP callers pass the same thing as `expectHashes`, and a `--dry-run`
  reports the conflict instead of a plan it would not carry out.
- every transaction is all-or-nothing. Files are staged next to their targets,
  journaled as one unit, then renamed into place; if a rename fails mid-way the
  files already committed are restored from their pre-images (and anything that
  cannot be restored is named for `thaum recover`). A read that goes stale
  between planning and commit is refused the same way, under the lock.

Each journal row records its provenance: `actor`, `request`, `txn`, `parents`
(for an undo, the transaction it inverts), the content hash on both sides
(`inputHash`/`outputHash`, plus the existing `before`/`after`), and — once per
transaction — the ops themselves. `--actor` and `--request` supply the labels
the CLI records by default.

`reverse` computes the inverse patch — add ↔ delete, move swap, and every hunk's
added/removed lines and line ranges swapped — so the reverse diff no longer has
to be written by hand. Whole-file deletes and writes cannot be reversed from the
diff alone; that is reported instead of guessed.

`undo` inverts the last *confirmed* patch (`--apply` writes it); `recover`
restores the most recent journal transaction, which is what makes a crashed or
partial apply recoverable. Recovery refuses to clobber work it did not write: if
a file no longer holds the post-image the journal recorded for it, that row is
reported as `drift` and left alone, because something edited it after the
transaction. `--force` is the deliberate rollback. The journal is a hash chain
(`prev` + entry → `hash`), and `thaum audit` walks both the journal and the
metrics ledger and reports the first broken link. It also fails closed: a line
it cannot parse is reported with its file and line instead of being dropped, so
a corrupt journal can never read as an empty, clean one — and `apply` refuses to
write on top of a journal that does not verify. A crash-torn *final* line is
tolerated and reported as such.

The journal directory holds `journal.jsonl` (the active segment), `segments/`
(sealed files, rotated at `journalSegmentRows` rows), `head.json` (the chain head
and row count, replaced atomically), `idem.jsonl` (a small ops-hash → transaction
index, so a retried patch does not re-read every historical row) and `backups/`
(content-addressed pre-images). Appending is O(1) in the journal's length rather
than O(rows). `thaum replay` goes further: it re-derives every transaction
from the recorded pre-image (the backup) and the recorded ops, compares the
result with the post-image hash the journal claims, and reports files whose
current bytes disagree with the journal's last word on them. It writes nothing,
so it is safe to run in CI; a mismatch means the journal and the tree have
diverged, and drift means something edited a file outside the journal. Set
`historyFile`
(or `SYMBOLIC_HISTORY_FILE`) to keep the confirmed ring across processes, and run
`thaum init` to scaffold it along with a `.thaum/` gitignore entry.

---

## Language profiles

`src/lang-profile.js` is a table, not a parser collection: per language it lists
comment delimiters, string delimiters (multiline / interpolation / escape /
doubled-quote rules), bracket pairs and whether indentation is significant.
Nothing is inferred semantically, and no grammar dependency is added.

Detection is extension → shebang → marker (`<?php`, `package main`,
`<!doctype html`), with explicit overrides:

- `SYMBOLIC_LANG=auto|off|js|py|go|rs|…` (env);
- `thaum.json` `languages: {".foo": "rs"}` for exotic extensions;
- `X-Symbolic-Lang` per request.

Two places consume it:

- **review lint** — the truncated-paste detector now scans brackets outside
  strings and comments, so a JS regex literal (`/[a{]/`), a template literal, a
  Rust lifetime (`'a`), a Python docstring or a Go raw string no longer raises a
  false `unbalanced-brackets` / `unbalanced-quotes` warning;
- **unified anchoring** — tokenization uses the profile, so comments and strings
  are single tokens and a regex is never split across punctuation.

The tables are lexical, not semantic: heredocs, Rust raw-string hash levels and
JSX tags are approximated, and `<` / `>` are never treated as brackets. Style
inference, symbol tables and an opt-in `node --check` / `py_compile` gate are
future work, not shipped.

## Measuring our own verdicts

Every response already carries a verdict: which anchoring tier fired, whether it
was stale, which dialect and language spoke, which rewrite rules ran.
`src/metrics.js` keeps those as counts and quantized tags — a fixed vocabulary,
no paths, no file contents, durations in fixed histograms — and flushes them to
`.thaum/metrics.jsonl` as a hash chain (the same `prev` + entry → `hash` scheme
as the apply journal). `thaum audit` verifies both; `thaum stats` reads them;
`GET /metrics` exposes Prometheus counters and `GET /stats` includes the summary.

Feedback is explicit and local: `POST /feedback` (or an `X-Symbolic-Feedback:
ok|bad` header) tags the last response, and `thaum feedback ok|bad` does the same
from a shell. Nothing is sent anywhere.

The harness's own verdicts are recorded too. Every tool call the service emits
gets a `tool_verdict` row with the outcome (`ok`, `failed`, `unknown`), the kind
of call, and — when the call failed — why (`not_found`, `ambiguous`,
`permission`, `missing_file`, `conflict`, `invalid`). Each call is counted once,
however many later turns quote it, so the counts measure events rather than
turns.

`thaum learn` turns the counts into deterministic proposals:

```
$ thaum learn
learn: 2 proposal(s) from 14 ledger row(s)
  1. set-config preflightRead=true  evidence: 4
     ...
  2. set-config verify=true  evidence: 3
     ...
$ thaum learn --accept 2   # writes verify:true into thaum.json
```

The proposals now include the harness's refusals, not just the service's own
counters: edits the harness rejected because the removed lines were not in the
file, or because they matched in more than one place, are evidence for reading
the file before planning — which is what turns "matches in three files" into
one concrete choice.

Only `set-config` proposals are auto-applicable, and only with `--accept`; the
loop is measure → propose → sign → data → behaviour, never measure → guess.

## Configuration

Every knob is an environment variable. A `thaum.json` in the working directory
(or the file named by `SYMBOLIC_CONFIG`) can set the same keys in camelCase; env
wins over the file, the file wins over the built-in default.

```json
{
  "prefer": "edit",
  "preflightRead": true,
  "verify": true,
  "root": ".",
  "blockSensitive": true,
  "lang": "auto",
  "languages": { ".foo": "rs" },
  "rules": [{ "name": "slack-house-style", "match": "^-  ", "replace": "- " }]
}
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `SYMBOLIC_HOST` | `127.0.0.1` | bind address |
| `SYMBOLIC_PORT` | `44088` | bind port; a `serve` that finds it busy falls back to `8787` then a random private port, and an explicit `--port` is a promise, not a preference |
| `SYMBOLIC_API_KEY` | *(empty)* | when set, require a matching `Bearer` / `X-API-Key` (timing-safe compare) |
| `SYMBOLIC_MODEL_ID` | `symbolic-edit` | default model name |
| `SYMBOLIC_PREFER` | `auto` | `auto` \| `patch` \| `edit` \| `bash` rendering strategy |
| `SYMBOLIC_PREFLIGHT_READ` | `0` | two-turn read-then-edit mode |
| `SYMBOLIC_VERIFY` | `0` | read back and verify after applying |
| `SYMBOLIC_DEFAULT_PATH` | *(empty)* | fallback path for diffs with no filename |
| `SYMBOLIC_ROOT` | *(empty)* | repository root for absolute-path containment |
| `SYMBOLIC_KEEP_TRAILING_WS` | `0` | preserve byte-exact trailing whitespace |
| `SYMBOLIC_BLOCK_SENSITIVE` | `0` | refuse edits to sensitive paths instead of warning |
| `SYMBOLIC_SCAN_SECRETS` | `1` | scan added lines for credential shapes |
| `SYMBOLIC_BLOCK_SECRETS` | `0` | refuse diffs that add a credential |
| `SYMBOLIC_MAX_CALLS` | `0` | cap tool calls per response (0 = no cap) |
| `SYMBOLIC_SHELL_FALLBACK` | `1` | allow scripted bash fallbacks |
| `SYMBOLIC_SHELL_DRIVER` | `node` | `node` \| `python3` scripted fallback driver |
| `SYMBOLIC_SHELL_POLICY` | `balanced` | `strict` \| `balanced` \| `off` effect policy |
| `SYMBOLIC_BLOCK_DANGEROUS_SHELL` | `1` | legacy alias: `0` forces `shellPolicy=off` |
| `SYMBOLIC_SHELL_ALLOW_NETWORK` | `0` | allow commands with network effects |
| `SYMBOLIC_SHELL_ALLOW_WRITES` | `0` | allow commands that write inside the root |
| `SYMBOLIC_SHELL_ALLOW_DELETES` | `0` | allow commands that delete inside the root |
| `SYMBOLIC_SHELL_OPAQUE_ALLOW` | *(build runners)* | executables whose opaque scripts are allowed |
| `SYMBOLIC_SHELL_ALLOWLIST` | *(empty)* | comma-separated prefixes; when set, only these run |
| `SYMBOLIC_LANG` | `auto` | `auto` \| `off` \| `js` \| `py` \| `go` \| `rs` \| … profile override |
| `SYMBOLIC_REANCHOR_FUZZY` | `0` | opt-in token-level re-anchoring (always warns) |
| `SYMBOLIC_REPO_SEARCH` | `1` | locate a hunk that has no path by searching the repository |
| `SYMBOLIC_REPO_SEARCH_MAX_FILES` | `2000` | files the walk may consider before it stops and says so |
| `SYMBOLIC_REPO_SEARCH_MAX_FILE_BYTES` | `524288` | skip files larger than this (they are rarely the target) |
| `SYMBOLIC_REPO_SEARCH_MAX_BYTES` | `33554432` | total bytes the walk may read |
| `SYMBOLIC_REPO_SEARCH_MAX_DEPTH` | `16` | directory depth limit |
| `SYMBOLIC_REPO_SEARCH_SKIP_DIRS` | *(empty)* | extra directory names to skip, comma-separated |
| `SYMBOLIC_REPO_SEARCH_MAX_OPTIONS` | `12` | places one question may offer before it asks for a narrower scope |
| `SYMBOLIC_REPLACE_ALL_CONFIRM_ABOVE` | `10` | `replace all` touching more files than this asks first (`0` = never ask) |
| `SYMBOLIC_VARIANT` | `medium` | effort dial: `low` \| `medium` \| `high` (a request can override it) |
| `SYMBOLIC_CONTEXT_WINDOW` | `120115099` | the input budget advertised in `limit.context` and used for percentages |
| `SYMBOLIC_MAX_OUTPUT` | `8192` | the output budget advertised in `limit.output` |
| `SYMBOLIC_MEMORY` | `1` | bounded local session memory (undo context, picked targets) |
| `SYMBOLIC_HISTORY_FILE` | *(empty)* | persist the confirmed-patch ring, e.g. `.thaum/history.json` |
| `SYMBOLIC_JOURNAL_DIR` | *(empty)* | override the `.thaum` journal/backup directory |
| `SYMBOLIC_CACHE_SIZE` | `64` | LRU entries for normalize+parse |
| `SYMBOLIC_MAX_BODY` | `4194304` | request body limit (bytes) |
| `SYMBOLIC_STATS_FILE` | *(empty)* | persist `/stats` across restarts |
| `SYMBOLIC_LOG` | `1` | one-line request log to stdout |
| `SYMBOLIC_LOG_FORMAT` | `text` | `text` \| `json` |

Response headers expose what happened: `X-Request-Id`, `X-Symbolic-Duration-Ms`,
`X-Symbolic-In-Tokens`, `X-Symbolic-Out-Tokens`, `X-Symbolic-Ops`,
`X-Symbolic-Format`, `X-Symbolic-Strategy`, `X-Symbolic-Warnings` (count),
`X-Symbolic-Warning-Details` (URI-encoded JSON, truncated),
`X-Symbolic-Cache` (`HIT`/`MISS`), `X-Symbolic-Receipts` (anchor-certificate
count) and `Server-Timing: thaum;dur=…`. `GET /stats`
aggregates them and includes the metrics summary; `GET /metrics` exposes
Prometheus counters; `POST /feedback` (or `X-Symbolic-Feedback: ok|bad`) tags
the last response. Token counts are
**approximations** (`chars / 4`), not tokenizer output — they exist to show the
input/output ratio, not to bill anything.

---

## Safety

- Binds to localhost by default; no outbound requests, no model calls.
- Paths are validated: absolute paths, `~`, drive letters, `..` traversal, NULs
  and empty segments are rejected before any tool call is built. With
  `SYMBOLIC_ROOT` set, absolute paths inside the root are made relative and
  contained; anything else is still rejected.
- Content is checked too: `.env*`, `.git/hooks`, `.github/workflows`, key files,
  `Dockerfile`, `package.json` and similar paths warn (or block with
  `SYMBOLIC_BLOCK_SENSITIVE=1`), and added lines are scanned for AWS/GitHub/
  Slack/Google keys, private-key blocks, inline credential assignments and
  webhook URLs. Warnings mask the credential; they never echo it.
- Shell fallbacks never interpolate raw paths or content into the command string.
- Shell commands from natural language are restricted to the first line (so a
  pasted diff is never executed as a command) and judged by `shell-effects`: a
  command is refused if it reads, writes or deletes outside the root, uses the
  network, writes, or deletes (each opt-in), or has effects the analyzer could
  not resolve. `balanced` allows opaque build/test runners; `strict` refuses all
  opaque commands, and inline-code flags (`node -e`, `sh -c`) are always refused.
  `SYMBOLIC_SHELL_ALLOWLIST` stays as a coarse convenience layer.
- Body size is capped; a too-large body is drained and rejected with `413`;
  malformed JSON gets `400` in OpenAI error shape; non-JSON content types get `415`.
- The agentic loop is finite (terminal reply after tool results, one repair cycle,
  one verify cycle).

---

## Limitations

- Semantic understanding is a deterministic structured layer (`SemanticFrame`,
  references, constraints, evidence), not a learned parser or AMR graph; it does
  not generate code or resolve merge conflicts. Hypothesised intents such as
  `reuse-previous-edit` are labelled as such and do not silently edit files.
- Dialogue state is in-memory and bounded per session; it is not a durable
  cross-restart conversation store. VCS status uses the `git`/`jj` CLIs when
  runnable and degrades to filesystem facts (marker, branch from HEAD) otherwise.
- Binary diffs are rejected with a warning.
- All paths must be relative to the harness working directory unless
  `SYMBOLIC_ROOT` lets an absolute path be contained.
- A whole-file payload needs an explicit path header; otherwise it is treated as
  an ambiguous request.
- Locating a hunk by content is a probe, not a symbol table: it matches the
  removed/context bytes (whitespace drift tolerated) under the repository root,
  which must be the harness's project (the cwd, `SYMBOLIC_ROOT`, or
  `X-Symbolic-Root`). A hunk whose text is too short, or whose text lives in more
  files than one question may list, is reported instead of guessed. The
  `.gitignore` support is a subset, and the walk stops at its budget rather than
  running long, so a very large repository can come back with a partial answer
  (it says so).
- A pure insertion with zero context needs either the `patch` tool or the `bash`
  fallback; there is no way to know the right line from the diff alone.
- Undo relies on a bounded history of *confirmed* patches (persisted only when
  `historyFile` is set) plus `.thaum/journal.jsonl` backups. Across a restart
  without that file, use `thaum reverse` to compute a reverse diff, or
  `thaum recover` to roll back the last journaled apply.
- Re-anchoring rewrites whitespace/indentation drift (loose/collapsed tiers); the
  opt-in fuzzy tier matches on non-whitespace characters and always warns.
  Content that no longer appears at all is reported as stale, not repaired.
- Apply is synchronous and single-process: a per-root lock prevents interleaved
  applies, and a plan is refused if the bytes it was made against moved (see
  `--expect-hash`), but large files are not offloaded to a worker thread.
- Rollback restores from the pre-images held in memory for the transaction being
  committed; a process killed between renames relies on `thaum recover` reading
  the journal. Neither path can undo a `chmod` that already succeeded.
  `thaum replay` verifies recorded transactions against their own backups — it
  skips move rows (replayed by the source row), binary files, and transactions
  whose ops or backups were not recorded by an older Thaum.
- `.gitattributes` / `.editorconfig` indent policy, `interdiff`/compose, `Only in`
  directory diffs, and binary patches via `git apply` are not implemented.
- Shell analysis is Bash-only and does not expand globs or variables; anything it
  cannot resolve is reported as `unknown` and refused rather than guessed.
- Language profiles are lexical, not parsers: heredocs, Rust raw-string hash
  levels and JSX tags are approximated, and `<` / `>` are never counted as
  brackets. Style inference, symbol tables and an opt-in syntax check are not
  implemented.
- Metrics are local-only and quantized: tags are a fixed vocabulary, paths and
  contents are never recorded, and `thaum learn` only proposes configuration
  that a human accepts with `--accept`.
- Symbol tables and cross-file impact analysis, the refactor algebra
  (`rename` / `extract` / `inline`), interval-algebra `compose` / `interdiff`,
  and style inference are not implemented.
- Multi-agent edit coordination (per-agent plans, region ownership, merge
  suggestions), external verifier adapters (LSP, `tsc`/`rustc`/`go`, test
  runners) and structural (AST) diff are not implemented. Review stays
  deterministic and lexical: it reports `PASS`/`FAIL` on what it can prove and
  does not claim a check it never ran.

---

## Layout

```
src/
  types.ts         the domain model: ops, hunks, changes, questions, options
  paths.ts         package-root resolution (works from src/ and dist/src/)
  config.ts        env + thaum.json configuration
  cache.ts         tiny LRU for normalize+parse
  normalize.ts     messy-whitespace normalization (rewrite system, idempotent)
  rewrite.ts       priority-ordered term-rewriting engine with provenance
  diff-parser.ts   multi-format diff -> internal ops
  anchors.ts       content anchoring, unification tiers, certificates, verification
  unify.ts         token lexer + token-level unification matcher
  lang-profile.ts  per-language lexical facts + syntax scanner
  intents.ts       simple NL commands
  semantic.ts      unified SemanticFrame parser, constraints and coreference
  dialogue.ts      event-sourced typed dialogue state (bounded per session)
  vcs.ts           Git/jj detection and repository-aware status summaries
  resolve.ts       locate a pathless hunk by content; ask which file/occurrence
  pending.ts       the question we asked, keyed by ask-call id, with a TTL
  variant.ts       effort dial (low/medium/high): resolution + capability gates
  context.ts       token budget: limit metadata, percentages, headers
  memory.ts        bounded session memory + deterministic compaction
  shell-policy.ts  effect-based shell policy over shell-effects
  safety.ts        sensitive-path policy + secret scan
  review.ts        deterministic diff lint
  metrics.ts       quantized, hash-chained usage counts (local only)
  learn.ts         deterministic proposals over the metrics ledger
  reverse.ts       reverse patch computation
  history.ts       confirmed-patch ring (optionally persisted)
  tool-adapter.ts  ops -> schema-adapted tool_calls, DEFAULT_TOOLS, toUnified
  respond.ts       turn decision, repair/verify, loop termination, token accounting
  state.ts         unified snapshot of every in-memory state machine
  ui.ts            self-contained local dashboard served at GET /ui
  manifest.ts      project manifest questions and conversation-root detection
  turn-phase.ts    explicit turn/request phase vocabulary and call-id prefixes
  interop.ts       /v1/responses + /v1/messages translation
  sessions.ts      Responses previous_response_id store
  apply.ts         transactional on-disk application, journal, lock, recover
  server.ts        HTTP + SSE + metrics + persistence
  cli.ts           thaum CLI
  mcp.ts           MCP stdio server
test/              516 node:test tests (run against dist/)
examples/          opencode configs, sample diffs, curl smoke test
scripts/demo.ts    offline parse + token demo
dist/              the build output (what bin/ and npm start run)
tsconfig.json      build config: whole tree, full `strict` enforced
tsconfig.strict.json  the release gate: `strict` + noUnusedLocals, no emit
```

### TypeScript status

Everything is TypeScript, and `npm run build` type-checks the whole tree —
`src`, `test` and `scripts` — with **full `strict` on**: `noImplicitAny` and
`strictNullChecks` together, so a parameter, a callback, a local, or a value
arriving from one of the three wire dialects (chat, Responses, Anthropic) has to
name its type *and* handle the case where it is absent.

`tsconfig.strict.json` is the heavier gate: the same `strict` settings plus
`noUnusedLocals`, emitting nothing, over the whole tree. It is what
`npm run typecheck:strict` runs before a release.

The narrowing is not cosmetic. A request body, an SSE frame, or a tool result
really can omit `messages`, `tools`, `content` or a path, so each of those
boundaries now says what it does when the value is missing instead of letting a
`undefined` reach a `.map()`, a path join, or a journal write. Representative
choices: a pathless hunk resolves against an empty key instead of `null`
(`anchors`, `resolve`), the parser reads its section through an accessor so the
callback-assigned binding still narrows (`diff-parser`), the CLI's parsed argv
carries `_: string[]` as a required field (`cli`), and the stats ledger
accumulates from whatever it already holds (`server`).

## License

MIT
