// Config enum handling (D19), the parse-cache fingerprint (D20) and certificate
// kind validation (D22).

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { configFingerprint, canonicalKey } from '../src/cache.js';
import { buildCertificates, verifyCertificate, certificateHash } from '../src/certificate.js';
import type { Op } from '../src/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(here, '../src/cli.js');

/** Run `thaum --print-config --json` with an overlay of environment variables. */
function printConfig(env: Record<string, string>): Record<string, any> {
  const out = execFileSync(process.execPath, [cli, '--print-config', '--json'], {
    env: { ...process.env, SYMBOLIC_LOG: '0', ...env },
    encoding: 'utf8',
  });
  return JSON.parse(out);
}

test('D19: SYMBOLIC_SHELL_POLICY is case-insensitive', () => {
  assert.equal(printConfig({ SYMBOLIC_SHELL_POLICY: 'BALANCED' }).config.shellPolicy, 'balanced');
  assert.equal(printConfig({ SYMBOLIC_SHELL_POLICY: 'Off' }).config.shellPolicy, 'off');
  assert.equal(printConfig({ SYMBOLIC_SHELL_POLICY: 'strict' }).config.shellPolicy, 'strict');
});

test('D19: an invalid shell policy falls back to the documented default', () => {
  // It used to fall back to the first *allowed* value, 'strict', which is
  // stricter than anything the user asked for.
  assert.equal(printConfig({ SYMBOLIC_SHELL_POLICY: 'nonsense' }).config.shellPolicy, 'balanced');
});

test('D19: the legacy switch still turns the policy off', () => {
  assert.equal(printConfig({ SYMBOLIC_BLOCK_DANGEROUS_SHELL: '0' }).config.shellPolicy, 'off');
});

/* ---------------------------------- D20 --------------------------------- */

test('D20: the parse-cache fingerprint ignores key order', () => {
  const a = configFingerprint({ root: '/r', languages: { js: 'js', py: 'py' } });
  const b = configFingerprint({ root: '/r', languages: { py: 'py', js: 'js' } });
  assert.equal(a, b);
});

test('D20: non-serializable rule parts still distinguish two rule sets', () => {
  const withFn = { name: 'r', match: /a/, rewrite: () => 'x' };
  const otherFn = { name: 'r', match: /b/, rewrite: () => 'y' };
  const plain = { name: 'r' };
  const prints = [
    configFingerprint({ rules: [withFn] }),
    configFingerprint({ rules: [otherFn] }),
    configFingerprint({ rules: [plain] }),
  ];
  assert.equal(new Set(prints).size, 3, 'JSON.stringify collapsed all of these to {}');
  // Sorted keys, explicit markers for the types JSON would drop.
  assert.equal(canonicalKey({ b: 1, a: 2 }), '{"a":num:2,"b":num:1}');
  assert.equal(canonicalKey(/x/gi), 're:x/gi');
  assert.match(canonicalKey({ f: () => 1 }), /^\{"f":fn:/);
  assert.notEqual(canonicalKey({ f: () => 1 }), canonicalKey({}));
});

/* ---------------------------------- D22 --------------------------------- */

const op: Op = { kind: 'update', path: 'a.js', hunks: [{ header: null, startOld: 1, startNew: 1, changes: [
  { type: 'del', text: 'a' },
  { type: 'add', text: 'b' },
] }] };

test('D22: a certificate with an unknown operation kind does not verify', () => {
  const [cert] = buildCertificates([op]);
  assert.equal(verifyCertificate(cert).ok, true, 'the generated certificate verifies');

  const forged = { ...cert, kind: 'chmod' };
  forged.sha256 = certificateHash(forged);
  const checked = verifyCertificate(forged);
  assert.equal(checked.ok, false);
  assert.match(checked.reason ?? '', /unknown operation kind/);
});

test('D22: a tampered certificate still fails on its hash', () => {
  const [cert] = buildCertificates([op]);
  const tampered = { ...cert, path: 'evil.js' };
  assert.equal(verifyCertificate(tampered).ok, false);
});
