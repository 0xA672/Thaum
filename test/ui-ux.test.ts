// UI/UX contract tests: self-contained dashboard interactions, explicit state
// transitions, cache observability and accessible status regions.

import test from 'node:test';
import assert from 'node:assert/strict';
import { dashboardHtml } from '../src/ui.js';
import { createAppServer } from '../src/server.js';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

test('dashboard includes deterministic ask box, quick commands, transitions and cache card', () => {
  const html = dashboardHtml('1.2.3', ['model-a']);
  for (const needle of [
    'ask-form', 'ask-q', 'ask-examples', 'ask-result', 'quick-commands',
    'stat-cache', 'transition-list', 'State transitions', 'deterministic · zero model',
    'visibilitychange', 'copy-note', 'aria-live="polite"', 'data-copy="bump the version"',
    'data-copy="ship it"', 'data-copy="what changed?"', 'data-copy="review my changes"', '/ask',
    'changes-badge', 'changes-summary', 'changes-files', 'changes-review', 'changes-result',
    'Review my changes', '/review-changes',
  ]) {
    assert.ok(html.includes(needle), `dashboard should contain ${needle}`);
  }
  // Still no external assets or network dependencies.
  assert.doesNotMatch(html, /https?:\/\/(?!127\.0\.0\.1|localhost)/);
  assert.doesNotMatch(html, /<script[^>]+src=/i);
});

test('server exposes UI interactions and cache stats via /ui and /stats', async () => {
  const server: Server = createAppServer({ log: false, port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const ui = await (await fetch(`${base}/ui`)).text();
    assert.match(ui, /Ask the codebase/);
    assert.match(ui, /ask-form/);
    assert.match(ui, /transition-list/);

    const stats: any = await (await fetch(`${base}/stats`)).json();
    assert.ok(stats.cache && typeof stats.cache === 'object');
    assert.equal(typeof stats.cache.hits, 'number');
    assert.equal(typeof stats.cache.misses, 'number');
    assert.equal(typeof stats.cache.entries, 'number');
    assert.equal(typeof stats.cache.maxEntries, 'number');
    assert.equal(typeof stats.cache.builds, 'number');
    assert.ok(stats.answerCache && typeof stats.answerCache === 'object');
    assert.equal(typeof stats.answerCache.hits, 'number');
    assert.equal(typeof stats.answerCache.misses, 'number');

    const changes: any = await (await fetch(`${base}/changes`)).json();
    assert.ok(['git', 'jj', 'none'].includes(changes.kind));
    assert.ok(Array.isArray(changes.files));
    assert.equal(typeof changes.clean, 'boolean');

    const reviewed: any = await (await fetch(`${base}/review-changes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })).json();
    assert.equal(typeof reviewed.ok, 'boolean');
    assert.equal(typeof reviewed.text, 'string');
    assert.match(reviewed.text, /(Working-tree review|Working tree is clean|No git or jj repository)/);

    const state: any = await (await fetch(`${base}/state?session=ui-test`)).json();
    assert.ok(Array.isArray(state.machines.dialogue.transitions));
    assert.ok(Array.isArray(state.machines.history.transitions));
    assert.ok(Array.isArray(state.machines.pending.transitions));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
