// Tests for network-issue knowledge: classification of common network errors,
// guidance/checklists, intent routing and reporting from tool output.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyNetworkIssue, detectNetworkIssue, networkIssueHint,
  describeNetworkHelp, describeNetworkDiagnosis, isNetworkQuestion,
} from '../src/world-knowledge.js';
import { parseIntent } from '../src/intents.js';
import { normalizeText } from '../src/normalize.js';
import { decide } from '../src/respond.js';

const run = (s: string, opts: any = {}) => parseIntent(normalizeText(s), opts);

function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const previous: Record<string, string | undefined> = {};
  for (const key of Object.keys(vars)) previous[key] = process.env[key];
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('network errors are classified into actionable kinds', () => {
  const cases: Array<[string, string]> = [
    ['npm ERR! code ENOTFOUND\nnpm ERR! errno ENOTFOUND', 'dns'],
    ['getaddrinfo EAI_AGAIN registry.npmjs.org', 'dns'],
    ['无法解析主机 registry.npmjs.org', 'dns'],
    ['connect ECONNREFUSED 127.0.0.1:5432', 'connection-refused'],
    ['连接被拒绝', 'connection-refused'],
    ['connect ETIMEDOUT 104.16.0.1:443', 'timeout'],
    ['request timed out after 30000ms', 'timeout'],
    ['连接超时', 'timeout'],
    ['read ECONNRESET', 'reset'],
    ['socket hang up', 'reset'],
    ['SSL certificate problem: self signed certificate in certificate chain', 'tls'],
    ['CERT_HAS_EXPIRED', 'tls'],
    ['证书过期', 'tls'],
    ['407 Proxy Authentication Required', 'proxy'],
    ['proxy error: tunneling socket could not be established', 'proxy'],
    ['network is unreachable', 'unreachable'],
    ['ERR_INTERNET_DISCONNECTED', 'offline'],
    ['502 Bad Gateway', 'http-5xx'],
    ['HTTP/1.1 504 Gateway Timeout', 'http-5xx'],
    ['npm ERR! network request to https://registry.npmjs.org/x failed', 'unknown'],
  ];
  for (const [text, kind] of cases) {
    assert.equal(classifyNetworkIssue(text)?.kind, kind, text);
  }
  for (const clean of ['all tests passed', 'const timeout = 50;', 'See docs/auth.md for authentication design', 'Applied 1 change to src/app.js.']) {
    assert.equal(classifyNetworkIssue(clean), null, clean);
  }
  assert.match(detectNetworkIssue('connect ECONNREFUSED 127.0.0.1:5432')!, /ECONNREFUSED/);
  assert.match(networkIssueHint('dns'), /DNS/);
  assert.match(networkIssueHint('tls'), /NODE_EXTRA_CA_CERTS/);
});

test('network help lists checks and env status without leaking proxy secrets', () => {
  withEnv({ HTTP_PROXY: 'http://user:supersecret@proxy.local:8080', NO_PROXY: 'localhost' }, () => {
    const help = describeNetworkHelp();
    assert.match(help, /Network troubleshooting/);
    assert.match(help, /shellAllowNetwork/);
    assert.match(help, /HTTP_PROXY: set \(value hidden\)/);
    assert.match(help, /NO_PROXY: set \(value hidden\)/);
    assert.match(help, /nslookup/);
    assert.match(help, /NODE_EXTRA_CA_CERTS/);
    assert.match(help, /ENOTFOUND\/EAI_AGAIN → DNS/);
    assert.doesNotMatch(help, /supersecret/);
  });
  withEnv({ HTTP_PROXY: undefined }, () => {
    assert.match(describeNetworkHelp(), /HTTP_PROXY: not set/);
  });
});

test('pasted network errors get targeted diagnosis', () => {
  const dns = describeNetworkDiagnosis('npm ERR! code ENOTFOUND\nnpm ERR! network request failed');
  assert.ok(dns);
  assert.match(dns, /DNS \/ name resolution failed/);
  assert.match(dns, /Detected: .*ENOTFOUND/);

  const tls = describeNetworkDiagnosis('SSL certificate problem: self signed certificate');
  assert.ok(tls);
  assert.match(tls, /TLS \/ certificate verification failed/);
  assert.match(tls, /system clock/);

  assert.equal(describeNetworkDiagnosis('all tests passed'), null);
});

test('network questions are recognized without hijacking commands', () => {
  assert.equal(isNetworkQuestion('network help'), true);
  assert.equal(isNetworkQuestion('network'), true);
  assert.equal(isNetworkQuestion('why is npm timing out?'), true);
  assert.equal(isNetworkQuestion('npm cannot connect to registry'), true);
  assert.equal(isNetworkQuestion('网络问题'), true);
  assert.equal(isNetworkQuestion('怎么解决代理超时'), true);
  assert.equal(isNetworkQuestion('npm ERR! code ENOTFOUND'), true);
  assert.equal(isNetworkQuestion('run npm test'), false);
  assert.equal(isNetworkQuestion('replace "a" with "b"'), false);
  assert.equal(isNetworkQuestion('todo fix timeout handling'), false);
  assert.equal(isNetworkQuestion('how do I authenticate?'), false);
});

test('network requests route through parseIntent', () => {
  const help = run('network help');
  assert.equal(help.intent, 'network-help');
  assert.match(help.reply!, /Network troubleshooting/);

  const question = run('why is npm timing out?', { root: process.cwd() });
  assert.equal(question.intent, 'network-help');
  assert.match(question.reply!, /Environment:/);

  const zh = run('网络问题');
  assert.equal(zh.intent, 'network-help');

  const pasted = run('npm ERR! code ENOTFOUND registry.npmjs.org', { root: process.cwd() });
  assert.equal(pasted.intent, 'network-help');
  assert.match(pasted.reply!, /DNS/);

  // A network command explains both the policy refusal and where to get help.
  const curl = run('run curl https://example.com', { root: process.cwd() });
  assert.equal(curl.intent, 'blocked');
  assert.match(curl.reply!, /Refusing:/);
  assert.match(curl.reply!, /Network commands are not run by default/);
  assert.match(curl.reply!, /network help/);

  // Publishing guidance points to network troubleshooting too.
  const pub = run('how do I publish this package to npm?', { root: process.cwd() });
  assert.equal(pub.intent, 'publish-guide');
  assert.match(pub.reply!, /network help/);
});

test('tool output with a network failure is explained to the user', () => {
  const fn = (name: string, props: string[]) => ({
    type: 'function',
    function: { name, parameters: { type: 'object', properties: Object.fromEntries(props.map((p) => [p, {}])) } },
  });
  const TOOLS = [fn('bash', ['command']), fn('read', ['path'])];
  const turn1 = decide({ model: 'symbolic-edit', tools: TOOLS, messages: [{ role: 'user', content: 'run npm test' }] }, { root: process.cwd() });
  const call = turn1.toolCalls[0]!;
  const messages = [
    { role: 'user', content: 'run npm test' },
    { role: 'assistant', content: null, tool_calls: [{ id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] },
    { role: 'tool', tool_call_id: call.id, content: 'npm ERR! code ENOTFOUND\nnpm ERR! errno ENOTFOUND\nnpm ERR! network request to https://registry.npmjs.org/x failed' },
  ];
  const turn2 = decide({ model: 'symbolic-edit', tools: TOOLS, messages }, { root: process.cwd() });
  assert.equal(turn2.mode, 'text');
  assert.match(turn2.text, /Network issue:/);
  assert.match(turn2.text, /DNS resolution failed/);
  assert.match(turn2.text, /network help/);
});

test('TLS and timeout failures in tool output get the matching hint', () => {
  const fn = (name: string, props: string[]) => ({
    type: 'function',
    function: { name, parameters: { type: 'object', properties: Object.fromEntries(props.map((p) => [p, {}])) } },
  });
  const TOOLS = [fn('bash', ['command']), fn('read', ['path'])];
  const turn1 = decide({ model: 'symbolic-edit', tools: TOOLS, messages: [{ role: 'user', content: 'run npm test' }] }, { root: process.cwd() });
  const call = turn1.toolCalls[0]!;
  for (const [output, pattern] of [
    ['request to https://registry.npmjs.org failed, reason: connect ETIMEDOUT 104.16.0.1:443', /timed out/i],
    ['SSL certificate problem: unable to get local issuer certificate', /TLS certificate problem/i],
  ] as Array<[string, RegExp]>) {
    const messages = [
      { role: 'user', content: 'run npm test' },
      { role: 'assistant', content: null, tool_calls: [{ id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] },
      { role: 'tool', tool_call_id: call.id, content: output },
    ];
    const turn2 = decide({ model: 'symbolic-edit', tools: TOOLS, messages }, { root: process.cwd() });
    assert.match(turn2.text, /Network issue:/);
    assert.match(turn2.text, pattern);
  }
});
