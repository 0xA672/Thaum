// Self-contained local dashboard served at GET /ui.
//
// The service keeps no front-end build: this returns one static HTML document
// with inline CSS and JS that polls the same JSON endpoints a harness uses
// (/health, /stats, /state, /v1/models). Everything is local, no external
// assets or fonts are fetched, and dynamic data is rendered with textContent
// rather than innerHTML so a path or memory note can never inject markup.

const esc = (value: unknown): string => String(value ?? '').replace(/[&<>"']/g, (ch) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] || ch
));

export function dashboardHtml(version: string, models: readonly string[]): string {
  const modelChips = models.map((m) => `<span class="chip">${esc(m)}</span>`).join('');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Thaum · local endpoint</title>
<style>
:root {
  --bg: #0b0f14;
  --bg-soft: #111822;
  --panel: #131b26;
  --panel-2: #18222f;
  --line: #263445;
  --text: #e6edf5;
  --muted: #8fa1b5;
  --accent: #5eead4;
  --accent-2: #a78bfa;
  --ok: #34d399;
  --warn: #fbbf24;
  --bad: #f87171;
  --radius: 14px;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
}
* { box-sizing: border-box; }
html { color-scheme: dark; }
body {
  margin: 0;
  min-height: 100vh;
  font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  color: var(--text);
  background:
    radial-gradient(1100px 520px at 82% -8%, rgba(94, 234, 212, 0.10), transparent 60%),
    radial-gradient(900px 480px at -10% 10%, rgba(167, 139, 250, 0.10), transparent 55%),
    var(--bg);
  line-height: 1.45;
}
.wrap { max-width: 1240px; margin: 0 auto; padding: 22px 18px 48px; }
header {
  display: flex; flex-wrap: wrap; align-items: center; gap: 12px 16px;
  padding-bottom: 16px; border-bottom: 1px solid var(--line); margin-bottom: 18px;
}
.brand { display: flex; align-items: center; gap: 10px; }
.logo {
  width: 34px; height: 34px; border-radius: 10px; display: grid; place-items: center;
  background: linear-gradient(135deg, var(--accent), var(--accent-2));
  color: #061018; font-weight: 800; font-size: 18px;
}
.brand h1 { margin: 0; font-size: 19px; letter-spacing: 0.2px; }
.brand .ver { font-family: var(--mono); font-size: 12px; color: var(--muted); }
.spacer { flex: 1 1 auto; }
.pill {
  display: inline-flex; align-items: center; gap: 7px; padding: 5px 11px;
  border: 1px solid var(--line); border-radius: 999px; font-size: 12.5px;
  background: var(--bg-soft); color: var(--muted);
}
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted); }
.pill.ok .dot { background: var(--ok); box-shadow: 0 0 10px rgba(52, 211, 153, 0.7); }
.pill.bad .dot { background: var(--bad); }
.pill.ok { color: var(--text); }
.controls { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
input[type="text"] {
  background: var(--bg-soft); color: var(--text); border: 1px solid var(--line);
  border-radius: 9px; padding: 7px 10px; font: inherit; font-size: 13px; width: 160px;
}
input[type="text"]:focus, button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
button {
  background: var(--panel-2); color: var(--text); border: 1px solid var(--line);
  border-radius: 9px; padding: 7px 12px; font: inherit; font-size: 13px; cursor: pointer;
}
button:hover { border-color: var(--accent); }
label.toggle { display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; color: var(--muted); }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin-bottom: 16px; }
.card {
  background: linear-gradient(180deg, var(--panel), var(--bg-soft));
  border: 1px solid var(--line); border-radius: var(--radius); padding: 14px 16px;
}
.card .k { font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); }
.card .v { font-size: 24px; font-weight: 700; margin-top: 4px; font-variant-numeric: tabular-nums; }
.card .sub { font-size: 12px; color: var(--muted); margin-top: 2px; font-family: var(--mono); overflow-wrap: anywhere; }
.grid { display: grid; grid-template-columns: minmax(0, 1.25fr) minmax(0, 1fr); gap: 14px; }
@media (max-width: 880px) { .grid { grid-template-columns: 1fr; } }
.panel {
  background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius);
  padding: 14px 16px; margin-bottom: 14px; min-width: 0;
}
.panel h2 {
  margin: 0 0 10px; font-size: 13px; text-transform: uppercase;
  letter-spacing: 0.09em; color: var(--muted); display: flex; align-items: center; gap: 8px;
}
.panel h3 {
  margin: 14px 0 6px; font-size: 12px; text-transform: uppercase;
  letter-spacing: 0.07em; color: var(--muted); display: flex; align-items: center; gap: 8px;
}
.kv { display: grid; grid-template-columns: 112px minmax(0, 1fr); gap: 4px 10px; font-size: 13px; }
.kv dt { color: var(--muted); }
.kv dd { margin: 0; overflow-wrap: anywhere; }
.mono { font-family: var(--mono); font-size: 12.5px; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; }
.chip {
  font-family: var(--mono); font-size: 11.5px; padding: 3px 8px; border-radius: 999px;
  border: 1px solid var(--line); background: var(--bg-soft); color: var(--muted);
}
.chip.on { color: var(--accent); border-color: rgba(94, 234, 212, 0.45); background: rgba(94, 234, 212, 0.08); }
.badge {
  display: inline-block; font-family: var(--mono); font-size: 11px; padding: 2px 7px;
  border-radius: 999px; border: 1px solid var(--line); color: var(--muted); background: var(--bg-soft);
}
.badge.ok { color: var(--ok); border-color: rgba(52, 211, 153, 0.45); }
.badge.warn { color: var(--warn); border-color: rgba(251, 191, 36, 0.45); }
.badge.bad { color: var(--bad); border-color: rgba(248, 113, 113, 0.45); }
.badge.accent { color: var(--accent); border-color: rgba(94, 234, 212, 0.45); }
.list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.list li {
  display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 8px;
  padding: 7px 9px; border: 1px solid var(--line); border-radius: 9px;
  background: var(--panel-2); font-size: 13px; min-width: 0;
}
.list li .grow { flex: 1 1 180px; min-width: 0; overflow-wrap: anywhere; }
.empty { color: var(--muted); font-size: 12.5px; font-style: italic; }
.endpoint { display: flex; gap: 8px; align-items: baseline; font-size: 12.5px; padding: 3px 0; }
.endpoint .m { font-family: var(--mono); font-size: 11px; width: 38px; color: var(--accent); }
.endpoint .p { font-family: var(--mono); overflow-wrap: anywhere; }
footer { margin-top: 20px; padding-top: 14px; border-top: 1px solid var(--line); color: var(--muted); font-size: 12px; display: flex; flex-wrap: wrap; gap: 8px; }
.err { color: var(--bad); font-size: 12.5px; }
.ask-form { display: flex; gap: 8px; flex-wrap: wrap; }
.ask-form input { flex: 1 1 280px; width: auto; min-width: 0; }
.ask-result { margin-top: 10px; font-size: 13px; }
.ask-result .answer {
  padding: 10px 12px; border: 1px solid var(--line); border-radius: 9px;
  background: var(--panel-2); white-space: pre-wrap; overflow-wrap: anywhere;
}
.ask-result .meta { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 6px; align-items: center; }
.ask-result .evidence { margin-top: 8px; display: flex; flex-direction: column; gap: 4px; }
.ask-result .ev { font-family: var(--mono); font-size: 12px; color: var(--muted); overflow-wrap: anywhere; }
.quick { margin-top: 10px; }
.actions { margin-top: 10px; display: flex; gap: 8px; flex-wrap: wrap; }
button.chip { cursor: pointer; background: var(--bg-soft); }
button.chip:hover { border-color: var(--accent); color: var(--text); }
details.panel summary {
  cursor: pointer; color: var(--muted); font-size: 12px; text-transform: uppercase;
  letter-spacing: 0.09em; outline: none;
}
details.panel summary:hover, details.panel summary:focus-visible { color: var(--text); outline: 2px solid var(--accent); outline-offset: 2px; }
.tr-wrap { overflow-x: auto; margin-top: 10px; }
table.tr { width: 100%; border-collapse: collapse; font-family: var(--mono); font-size: 11.5px; }
table.tr th, table.tr td { text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--line); vertical-align: top; overflow-wrap: anywhere; }
table.tr th { color: var(--muted); font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; font-size: 10.5px; }
@media (prefers-reduced-motion: reduce) { * { transition: none !important; animation: none !important; } }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="brand">
      <div class="logo" aria-hidden="true">T</div>
      <div>
        <h1>Thaum</h1>
        <div class="ver">v${esc(version)} · deterministic · zero-model</div>
      </div>
    </div>
    <div class="spacer"></div>
    <div class="controls">
      <label class="toggle" for="session">session</label>
      <input id="session" type="text" value="default" spellcheck="false" autocomplete="off" aria-label="Session id">
      <button id="refresh" type="button">Refresh</button>
      <label class="toggle"><input id="auto" type="checkbox" checked> auto</label>
    </div>
    <span id="status" class="pill" title="service liveness"><span class="dot"></span><span id="status-text">connecting…</span></span>
  </header>

  <section class="cards" aria-label="Totals">
    <div class="card"><div class="k">Requests</div><div class="v" id="stat-requests">–</div><div class="sub" id="stat-uptime">uptime –</div></div>
    <div class="card"><div class="k">Tool calls</div><div class="v" id="stat-calls">–</div><div class="sub" id="stat-duration">–</div></div>
    <div class="card"><div class="k">Tokens</div><div class="v" id="stat-tokens">–</div><div class="sub" id="stat-tokens-sub">in / out</div></div>
    <div class="card"><div class="k">Warnings · errors</div><div class="v" id="stat-warn">–</div><div class="sub" id="stat-warn-sub">tool results</div></div>
    <div class="card"><div class="k">Index cache</div><div class="v" id="stat-cache">–</div><div class="sub" id="stat-cache-sub">hits / misses</div></div>
  </section>

  <section class="panel" aria-labelledby="h-ask">
    <h2 id="h-ask">Ask the codebase <span class="badge accent">deterministic · zero model</span></h2>
    <form id="ask-form" class="ask-form">
      <input id="ask-q" type="text" placeholder="Where is decide defined?" spellcheck="false" autocomplete="off" aria-label="Codebase question">
      <button type="submit" id="ask-submit">Ask</button>
      <button type="button" id="ask-clear">Clear</button>
    </form>
    <div class="chips quick" id="ask-examples" aria-label="Example questions">
      <button type="button" class="chip" data-ask="where is decide defined?">where is decide defined?</button>
      <button type="button" class="chip" data-ask="what is the value of MAX_ENTRIES?">value of MAX_ENTRIES</button>
      <button type="button" class="chip" data-ask="who calls parseIntent?">who calls parseIntent?</button>
      <button type="button" class="chip" data-ask="what does src/state.ts export?">exports of src/state.ts</button>
    </div>
    <div id="ask-result" class="ask-result" aria-live="polite"></div>
    <div class="chips quick" id="quick-commands" aria-label="Copyable commands">
      <button type="button" class="chip" data-copy="bump the version">copy: bump the version</button>
      <button type="button" class="chip" data-copy="ship it">copy: ship it</button>
      <button type="button" class="chip" data-copy="what changed?">copy: what changed?</button>
      <button type="button" class="chip" data-copy="review my changes">copy: review my changes</button>
      <button type="button" class="chip" data-copy="repo status">copy: repo status</button>
    </div>
  </section>

  <section class="panel" aria-labelledby="h-changes">
    <h2 id="h-changes">Working tree <span class="badge" id="changes-badge">–</span></h2>
    <div class="sub" id="changes-summary">Loading working-tree status…</div>
    <div class="chips" id="changes-files"></div>
    <div class="actions">
      <button type="button" id="changes-review">Review my changes</button>
    </div>
    <div id="changes-result" class="ask-result" aria-live="polite"></div>
  </section>

  <div class="grid">
    <div>
      <section class="panel" aria-labelledby="h-state">
        <h2 id="h-state">State machines <span class="badge accent" id="state-session">default</span></h2>
        <h3>Turn phase</h3>
        <div class="kv">
          <dt>current</dt><dd><span class="badge accent" id="turn-current">–</span></dd>
          <dt>phases</dt><dd><div class="chips" id="turn-phases"></div></dd>
        </div>
        <h3>Dialogue</h3>
        <div class="kv">
          <dt>turn</dt><dd id="dlg-turn">–</dd>
          <dt>phase</dt><dd id="dlg-phase">–</dd>
          <dt>last</dt><dd id="dlg-last">–</dd>
          <dt>targets</dt><dd class="mono" id="dlg-targets">–</dd>
          <dt>events</dt><dd id="dlg-events">–</dd>
        </div>
        <h3>Pending questions</h3>
        <div class="kv"><dt>open</dt><dd id="pending-open">–</dd></div>
        <ul class="list" id="pending-list"></ul>
        <h3>Memory</h3>
        <div class="kv"><dt>stored</dt><dd id="memory-size">–</dd></div>
        <ul class="list" id="memory-list"></ul>
        <h3>Patch history</h3>
        <div class="kv"><dt>patches</dt><dd id="history-size">–</dd></div>
        <ul class="list" id="history-list"></ul>
        <h3>Ledger</h3>
        <div class="kv">
          <dt>metrics</dt><dd id="metrics-summary">–</dd>
          <dt>responses</dt><dd id="responses-sessions">–</dd>
        </div>
      </section>
      <details class="panel">
        <summary>State transitions (dialogue · pending · history)</summary>
        <div id="transition-list" class="tr-wrap"></div>
      </details>
    </div>
    <div>
      <section class="panel" aria-labelledby="h-models">
        <h2 id="h-models">Models</h2>
        <ul class="list" id="model-list"></ul>
      </section>
      <section class="panel" aria-labelledby="h-dial">
        <h2 id="h-dial">Dial &amp; config</h2>
        <div class="kv" id="config-kv"></div>
      </section>
      <section class="panel" aria-labelledby="h-endpoints">
        <h2 id="h-endpoints">Endpoints</h2>
        <div class="endpoint"><span class="m">POST</span><span class="p">/v1/chat/completions</span></div>
        <div class="endpoint"><span class="m">POST</span><span class="p">/v1/responses</span></div>
        <div class="endpoint"><span class="m">POST</span><span class="p">/v1/messages</span></div>
        <div class="endpoint"><span class="m">POST</span><span class="p">/parse</span></div>
        <div class="endpoint"><span class="m">POST</span><span class="p">/semantic</span></div>
        <div class="endpoint"><span class="m">POST</span><span class="p">/reverse · /review · /undo · /feedback</span></div>
        <div class="endpoint"><span class="m">POST</span><span class="p">/ask · /code-fact</span></div>
        <div class="endpoint"><span class="m">GET</span><span class="p">/state?session=… · /stats · /metrics</span></div>
        <div class="endpoint"><span class="m">GET</span><span class="p">/v1/models · /health · /ui</span></div>
      </section>
      <section class="panel" aria-labelledby="h-build">
        <h2 id="h-build">Build</h2>
        <div class="chips">${modelChips}</div>
      </section>
    </div>
  </div>

  <footer>
    <span>local only · no inference · no network egress</span>
    <span class="spacer"></span>
    <span id="last-updated" class="mono"></span>
    <span id="copy-note" class="mono" aria-live="polite"></span>
    <span id="error" class="err" role="status" aria-live="polite"></span>
  </footer>
</div>
<script>
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var sessionInput = $('session');
  var autoInput = $('auto');
  var timer = null;

  function readSession() {
    var raw = sessionInput.value.trim();
    return raw || 'default';
  }
  var saved = localStorage.getItem('thaum.session');
  if (saved) sessionInput.value = saved;
  sessionInput.addEventListener('change', function () {
    localStorage.setItem('thaum.session', readSession());
    refresh();
  });

  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null && text !== '') n.textContent = String(text);
    return n;
  }
  function badge(text, cls) { return el('span', 'badge' + (cls ? ' ' + cls : ''), text); }
  function fmtNum(n) { return Number(n || 0).toLocaleString('en-US'); }
  function fmtTime(ms) {
    if (!ms) return '–';
    try { return new Date(ms).toLocaleTimeString(); } catch (e) { return String(ms); }
  }
  function setText(id, text) { var n = $(id); if (n) n.textContent = text === undefined || text === null ? '–' : String(text); }
  function stateBadge(state) {
    var cls = state === 'open' ? 'warn' : state === 'answered' ? 'ok' : state === 'dismissed' || state === 'expired' ? 'bad' : '';
    return badge(state, cls);
  }

  function getJson(path) {
    return fetch(path, { headers: { accept: 'application/json' }, cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error(path + ' -> HTTP ' + r.status);
      return r.json();
    });
  }

  function renderModels(models) {
    var list = $('model-list');
    clear(list);
    (models.data || []).forEach(function (m) {
      var li = el('li');
      li.appendChild(badge(m.id, 'accent'));
      var grow = el('div', 'grow');
      grow.appendChild(el('div', '', m.name || m.id));
      var limit = m.limit || {};
      grow.appendChild(el('div', 'mono', 'context ' + fmtNum(limit.context) + ' · output ' + fmtNum(limit.output)));
      li.appendChild(grow);
      list.appendChild(li);
    });
  }

  function renderConfig(state) {
    var kv = $('config-kv');
    clear(kv);
    var cfg = state.config || {};
    var gates = cfg.gates || {};
    var rows = [
      ['dial', cfg.variant || 'medium'],
      ['gates', Object.keys(gates).filter(function (k) { return gates[k]; }).join(', ')],
      ['memory', cfg.memory ? 'on' : 'off'],
      ['repo search', cfg.repoSearch ? 'on' : 'off'],
      ['verify', cfg.verify ? 'on' : 'off'],
      ['preflight', cfg.preflightRead ? 'on' : 'off'],
      ['version', (state.service || {}).version]
    ];
    rows.forEach(function (row) {
      kv.appendChild(el('dt', '', row[0]));
      kv.appendChild(el('dd', 'mono', row[1]));
    });
  }

  function renderState(state) {
    var m = state.machines || {};
    setText('state-session', state.session || 'default');
    var turn = m.turn || {};
    setText('turn-current', turn.current || 'unknown');
    var phaseBox = $('turn-phases');
    clear(phaseBox);
    (turn.phases || []).forEach(function (p) {
      var chip = el('span', 'chip' + (p === turn.current ? ' on' : ''), p);
      if (turn.descriptions && turn.descriptions[p]) chip.title = turn.descriptions[p];
      phaseBox.appendChild(chip);
    });

    var d = m.dialogue || {};
    setText('dlg-turn', d.turn);
    setText('dlg-phase', d.phase || 'idle');
    setText('dlg-last', (d.lastIntent || 'none') + ' · ' + (d.lastFormat || 'none') + ' · ' + (d.lastOutcome || 'unknown'));
    setText('dlg-targets', (d.lastTargets || []).join(', ') || '–');
    setText('dlg-events', d.events);

    var p = m.pending || {};
    setText('pending-open', p.open + ' open · ' + (p.records || []).length + ' recorded');
    var pl = $('pending-list');
    clear(pl);
    (p.records || []).slice().reverse().forEach(function (r) {
      var li = el('li');
      li.appendChild(badge(String(r.id).slice(0, 14), 'accent'));
      li.appendChild(stateBadge(r.state));
      if (r.outcome) li.appendChild(badge(r.outcome));
      var grow = el('div', 'grow', (r.questions || []).length + ' question(s) · ' + r.ops + ' op(s)');
      li.appendChild(grow);
      li.appendChild(el('span', 'mono', fmtTime(r.askedAt)));
      pl.appendChild(li);
    });
    if (!pl.firstChild) pl.appendChild(el('li', 'empty', 'no questions recorded'));

    var mem = m.memory || {};
    setText('memory-size', mem.size + ' / ' + mem.maxEntries + ' item(s)');
    var ml = $('memory-list');
    clear(ml);
    (mem.entries || []).slice(-6).reverse().forEach(function (e) {
      var li = el('li');
      li.appendChild(badge(e.kind, 'accent'));
      li.appendChild(el('div', 'grow', e.text));
      if (e.path) li.appendChild(el('span', 'mono', e.path));
      li.appendChild(el('span', 'mono', 'uses ' + e.uses + (e.oneShot ? ' · one-off' : '')));
      ml.appendChild(li);
    });
    if (!ml.firstChild) ml.appendChild(el('li', 'empty', 'nothing remembered for this session'));

    var h = m.history || {};
    setText('history-size', h.size + ' patch(es) · last confirmed ' + (h.lastConfirmed || '–'));
    var hl = $('history-list');
    clear(hl);
    (h.entries || []).slice(-6).reverse().forEach(function (e) {
      var li = el('li');
      li.appendChild(badge(e.key, 'accent'));
      li.appendChild(badge(e.status, e.status === 'confirmed' ? 'ok' : 'warn'));
      li.appendChild(badge(e.landedOutcome));
      var grow = el('div', 'grow mono', e.ops + ' op(s)' + (e.paths && e.paths.length ? ' · ' + e.paths.join(', ') : ''));
      li.appendChild(grow);
      li.appendChild(el('span', 'mono', fmtTime(e.at)));
      hl.appendChild(li);
    });
    if (!hl.firstChild) hl.appendChild(el('li', 'empty', 'no patches planned yet'));

    var led = m.metrics || {};
    setText('metrics-summary',
      led.counters + ' counter(s) · ' + led.histograms + ' histogram(s) · ring ' + led.ring
      + ' · counted calls ' + led.counted + ' · pending ' + led.pending);
    setText('responses-sessions', (m.responses || {}).sessions);
    renderTransitions(m);
  }

  function renderTransitions(m) {
    var box = $('transition-list');
    if (!box) return;
    clear(box);
    var machines = [
      ['dialogue', m.dialogue || {}],
      ['pending', m.pending || {}],
      ['history', m.history || {}],
      ['sessionFlags', m.sessionFlags || {}]
    ];
    var any = false;
    machines.forEach(function (pair) {
      var name = pair[0], data = pair[1], list = data.transitions || [];
      if (!list.length) return;
      any = true;
      box.appendChild(el('h3', '', name + ' (' + list.length + ' transitions)'));
      var table = el('table', 'tr');
      var thead = document.createElement('thead');
      var headRow = document.createElement('tr');
      ['from', 'event', 'to'].forEach(function (label) { headRow.appendChild(el('th', '', label)); });
      thead.appendChild(headRow);
      table.appendChild(thead);
      var tbody = document.createElement('tbody');
      list.forEach(function (t) {
        var row = document.createElement('tr');
        [t.from, t.event, t.to].forEach(function (v) { row.appendChild(el('td', '', v)); });
        tbody.appendChild(row);
      });
      table.appendChild(tbody);
      box.appendChild(table);
    });
    if (!any) box.appendChild(el('div', 'empty', 'no transitions recorded yet'));
  }

  function refresh() {
    var session = readSession();
    $('error').textContent = '';
    Promise.all([
      getJson('/health'),
      getJson('/stats'),
      getJson('/state?session=' + encodeURIComponent(session)),
      getJson('/v1/models')
    ]).then(function (results) {
      var health = results[0], stats = results[1], state = results[2], models = results[3];
      var status = $('status');
      status.className = 'pill ok';
      setText('status-text', 'live · ' + fmtTime(Date.now()));
      setText('stat-requests', fmtNum(stats.requests));
      setText('stat-uptime', 'uptime ' + Math.round(Number(health.uptime || 0)) + 's');
      setText('stat-calls', fmtNum(stats.toolCalls));
      var dur = stats.durations || {};
      setText('stat-duration', (dur.count || 0) + ' handled · avg '
        + (dur.count ? Math.round((dur.totalMs || 0) / dur.count) + 'ms' : '–'));
      setText('stat-tokens', fmtNum(stats.inTokens) + ' / ' + fmtNum(stats.outTokens));
      setText('stat-warn', fmtNum(stats.warnings) + ' · ' + fmtNum(stats.errors));
      var cache = stats.cache || {};
      var answerCache = stats.answerCache || {};
      setText('stat-cache', fmtNum(cache.hits) + ' / ' + fmtNum(cache.misses));
      setText('stat-cache-sub', (cache.entries || 0) + '/' + (cache.maxEntries || 0) + ' idx · '
        + (cache.builds || 0) + ' build · ' + (cache.lastBuildMs || 0) + 'ms · ans '
        + fmtNum(answerCache.hits || 0) + '/' + fmtNum(answerCache.misses || 0));
      renderModels(models);
      renderConfig(state);
      renderState(state);
      loadChanges();
      setText('last-updated', 'updated ' + fmtTime(Date.now()));
    }).catch(function (err) {
      var status = $('status');
      status.className = 'pill bad';
      setText('status-text', 'offline');
      $('error').textContent = String(err && err.message ? err.message : err);
    });
  }

  function setCopyNote(text) { setText('copy-note', text); }
  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        setCopyNote('copied: ' + text);
      }).catch(function () { setCopyNote('copy failed — select manually: ' + text); });
      return;
    }
    try {
      var area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', 'readonly');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      var ok = document.execCommand('copy');
      document.body.removeChild(area);
      setCopyNote(ok ? 'copied: ' + text : 'copy failed — select manually: ' + text);
    } catch (e) {
      setCopyNote('copy failed — select manually: ' + text);
    }
  }

  function renderAskAnswer(data) {
    var box = $('ask-result');
    if (!box) return;
    clear(box);
    var meta = el('div', 'meta');
    var cls = data.status === 'confirmed' ? 'ok' : data.status === 'ambiguous' ? 'warn' : 'accent';
    meta.appendChild(badge(data.evidenceClass || data.status || 'unknown', cls));
    if (data.kind) meta.appendChild(badge(data.kind));
    box.appendChild(meta);
    box.appendChild(el('div', 'answer', data.answer || data.text || ''));
    var evidence = data.evidence || [];
    if (evidence.length) {
      var evBox = el('div', 'evidence');
      evidence.slice(0, 8).forEach(function (item) {
        var where = item.file ? (item.file + (item.line ? ':' + item.line : '') + (item.column ? ':' + item.column : '')) : '';
        var bits = [];
        if (where) bits.push(where);
        if (item.symbol) bits.push(item.symbol);
        if (item.detail) bits.push(item.detail);
        evBox.appendChild(el('div', 'ev', bits.join(' · ')));
      });
      if (evidence.length > 8) evBox.appendChild(el('div', 'ev', '+ ' + (evidence.length - 8) + ' more evidence item(s)'));
      box.appendChild(evBox);
    }
    if (data.warnings && data.warnings.length) {
      box.appendChild(el('div', 'ev', 'Notes: ' + data.warnings.slice(0, 3).join(' · ')));
    }
  }

  function askQuestion(question) {
    var box = $('ask-result');
    if (!box) return;
    if (!question) { clear(box); return; }
    clear(box);
    box.appendChild(el('div', 'empty', 'Searching the symbolic index…'));
    var submit = $('ask-submit');
    if (submit) submit.disabled = true;
    fetch('/ask', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ question: question })
    }).then(function (r) {
      return r.json().then(function (payload) { return { ok: r.ok, payload: payload }; });
    }).then(function (res) {
      if (submit) submit.disabled = false;
      if (!res.ok) {
        clear(box);
        var message = (res.payload && res.payload.error && res.payload.error.message) || 'question failed';
        box.appendChild(el('div', 'err', message));
        return;
      }
      renderAskAnswer(res.payload);
    }).catch(function (err) {
      if (submit) submit.disabled = false;
      clear(box);
      box.appendChild(el('div', 'err', String(err && err.message ? err.message : err)));
    });
  }

  function renderChanges(data) {
    var badgeNode = $('changes-badge');
    var summaryNode = $('changes-summary');
    var filesNode = $('changes-files');
    if (!badgeNode || !summaryNode || !filesNode) return;
    clear(filesNode);
    if (!data) return;
    if (data.kind === 'none') {
      badgeNode.textContent = 'no vcs';
      badgeNode.className = 'badge warn';
      summaryNode.textContent = 'No git or jj repository was found under the configured root.';
      return;
    }
    var n = (data.files || []).length;
    badgeNode.textContent = data.clean ? 'clean' : (n + ' changed');
    badgeNode.className = 'badge ' + (data.clean ? 'ok' : 'warn');
    var bits = [];
    bits.push((data.staged || 0) + ' staged');
    bits.push((data.unstaged || 0) + ' unstaged');
    bits.push((data.untracked || 0) + ' untracked');
    bits.push('+' + (data.additions || 0) + ' / -' + (data.deletions || 0));
    if (data.branch) bits.push('branch ' + data.branch);
    summaryNode.textContent = bits.join(' · ');
    (data.files || []).slice(0, 12).forEach(function (f) {
      var stat = (f.added !== null || f.deleted !== null)
        ? ' (+' + (f.added || 0) + ' -' + (f.deleted || 0) + ')' : '';
      filesNode.appendChild(el('span', 'chip', f.path + stat));
    });
    if (n > 12) filesNode.appendChild(el('span', 'chip', '+' + (n - 12) + ' more'));
  }

  function loadChanges() {
    return getJson('/changes').then(renderChanges).catch(function () { /* optional on older servers */ });
  }

  function reviewChanges() {
    var box = $('changes-result');
    if (!box) return;
    clear(box);
    box.appendChild(el('div', 'empty', 'Reviewing the working tree deterministically…'));
    var btn = $('changes-review');
    if (btn) btn.disabled = true;
    fetch('/review-changes', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ session_id: readSession() })
    }).then(function (r) {
      return r.json().then(function (payload) { return { ok: r.ok, payload: payload }; });
    }).then(function (res) {
      if (btn) btn.disabled = false;
      clear(box);
      if (!res.ok) {
        var message = (res.payload && res.payload.error && res.payload.error.message) || 'review failed';
        box.appendChild(el('div', 'err', message));
        return;
      }
      var meta = el('div', 'meta');
      meta.appendChild(badge(res.payload.ok ? 'review ok' : 'problems found', res.payload.ok ? 'ok' : 'warn'));
      box.appendChild(meta);
      box.appendChild(el('div', 'answer', res.payload.text || ''));
    }).catch(function (err) {
      if (btn) btn.disabled = false;
      clear(box);
      box.appendChild(el('div', 'err', String(err && err.message ? err.message : err)));
    });
  }

  (function initActions() {
    var form = $('ask-form');
    if (form) {
      form.addEventListener('submit', function (ev) {
        ev.preventDefault();
        askQuestion($('ask-q').value.trim());
      });
    }
    var clearBtn = $('ask-clear');
    if (clearBtn) {
      clearBtn.addEventListener('click', function () {
        $('ask-q').value = '';
        clear($('ask-result'));
        $('ask-q').focus();
      });
    }
    var examples = $('ask-examples');
    if (examples) {
      examples.addEventListener('click', function (ev) {
        var target = ev.target;
        var q = target && target.getAttribute ? target.getAttribute('data-ask') : '';
        if (!q) return;
        $('ask-q').value = q;
        askQuestion(q);
      });
    }
    var quick = $('quick-commands');
    if (quick) {
      quick.addEventListener('click', function (ev) {
        var target = ev.target;
        var text = target && target.getAttribute ? target.getAttribute('data-copy') : '';
        if (text) copyText(text);
      });
    }
    var reviewBtn = $('changes-review');
    if (reviewBtn) reviewBtn.addEventListener('click', reviewChanges);
  })();

  function syncAuto() {
    if (timer) { clearInterval(timer); timer = null; }
    if (autoInput.checked && !document.hidden) timer = setInterval(refresh, 2500);
  }
  $('refresh').addEventListener('click', refresh);
  autoInput.addEventListener('change', syncAuto);
  document.addEventListener('visibilitychange', function () {
    syncAuto();
    if (!document.hidden) refresh();
  });
  syncAuto();
  refresh();
})();
</script>
</body>
</html>
`;
}
