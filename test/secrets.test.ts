import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  storeSecret, getSecret, hasSecret, listSecrets, deleteSecret, describeVault,
  resolveVaultPath, SecretError,
} from '../src/secrets.js';
import { packageRoot } from '../src/paths.js';

const root = packageRoot();
const cli = join(root, 'dist', 'src', 'cli.js');

test('secrets are encrypted at rest and readable with the same passphrase', () => {
  const dir = mkdtempSync(join(tmpdir(), 'thaum-secret-'));
  const vaultFile = join(dir, 'secrets.vault.json');
  const env = { SYMBOLIC_VAULT_PASSPHRASE: 'correct horse battery staple' };
  const meta = storeSecret('git-ssh-password', 'super-secret-ssh-password', {
    vaultFile, env, kind: 'ssh', scope: 'user',
  });
  assert.equal(meta.name, 'git-ssh-password');
  assert.equal(meta.kind, 'ssh-password');
  assert.equal(meta.scope, 'user');
  const raw = readFileSync(vaultFile, 'utf8');
  assert.equal(raw.includes('super-secret-ssh-password'), false, 'plaintext value must never hit disk');
  assert.equal(raw.includes('correct horse battery staple'), false, 'passphrase must never hit disk');
  assert.match(raw, /"kdf": "scrypt"/);
  assert.match(raw, /"algorithm": "aes-256-gcm"/);

  assert.equal(getSecret('git-ssh-password', { vaultFile, env }), 'super-secret-ssh-password');
  assert.equal(hasSecret('git-ssh-password', { vaultFile, env }), true);
  const list = listSecrets({ vaultFile, env });
  assert.equal(list.length, 1);
  assert.equal(list[0]!.name, 'git-ssh-password');
  assert.equal((list[0] as any).data, undefined, 'list never includes ciphertext');
  const described = describeVault({ vaultFile, env });
  assert.equal(described.exists, true);
  assert.equal(described.kdf, 'scrypt');
  assert.equal(described.secretCount, 1);
  assert.equal(JSON.stringify(described).includes('super-secret-ssh-password'), false);
  assert.equal(deleteSecret('git-ssh-password', { vaultFile, env }), true);
  assert.equal(getSecret('git-ssh-password', { vaultFile, env }), null);
});

test('wrong passphrase or tampered ciphertext fails closed with a SecretError', () => {
  const dir = mkdtempSync(join(tmpdir(), 'thaum-secret-wrong-'));
  const vaultFile = join(dir, 'vault.json');
  const env = { SYMBOLIC_VAULT_PASSPHRASE: 'right-passphrase' };
  storeSecret('token', 'value-1', { vaultFile, env, kind: 'token' });
  assert.throws(
    () => getSecret('token', { vaultFile, env: { SYMBOLIC_VAULT_PASSPHRASE: 'wrong-passphrase' } }),
    (err: unknown) => err instanceof SecretError && /decrypt|passphrase|tamper/i.test(err.message),
  );
  const data = JSON.parse(readFileSync(vaultFile, 'utf8'));
  const cipher = Buffer.from(data.secrets.token.data, 'base64');
  cipher[0] = cipher[0]! ^ 0xff;
  data.secrets.token.data = cipher.toString('base64');
  writeFileSync(vaultFile, JSON.stringify(data));
  assert.throws(
    () => getSecret('token', { vaultFile, env }),
    (err: unknown) => err instanceof SecretError && err.code === 'decrypt_failed',
  );
});

test('local key file mode works without a passphrase and lives outside the vault', () => {
  const dir = mkdtempSync(join(tmpdir(), 'thaum-secret-key-'));
  const vaultFile = join(dir, 'nested', 'vault.json');
  const env: Record<string, string | undefined> = {};
  const saved = { ...process.env };
  try {
    delete process.env.SYMBOLIC_VAULT_PASSPHRASE;
    delete process.env.THAUM_VAULT_PASSPHRASE;
    storeSecret('api-token', 'token-value', { vaultFile, env, kind: 'api-key' });
    assert.equal(getSecret('api-token', { vaultFile, env }), 'token-value');
    const keyFile = join(dir, 'nested', 'vault.key');
    const rawKey = readFileSync(keyFile, 'utf8').trim();
    assert.equal(Buffer.from(rawKey, 'base64').length, 32);
    const vaultRaw = readFileSync(vaultFile, 'utf8');
    assert.equal(vaultRaw.includes(rawKey), false);
    assert.equal(vaultRaw.includes('token-value'), false);
  } finally {
    for (const key of Object.keys(saved)) if (saved[key] !== undefined) process.env[key] = saved[key];
  }
});

test('resolveVaultPath supports user and project scopes', () => {
  const home = mkdtempSync(join(tmpdir(), 'thaum-secret-home-'));
  const repo = mkdtempSync(join(tmpdir(), 'thaum-secret-repo-'));
  assert.equal(resolveVaultPath({ home, env: {} }), join(home, '.thaum', 'secrets.vault.json'));
  assert.equal(resolveVaultPath({ root: repo, scope: 'project' }), join(repo, '.thaum', 'secrets.vault.json'));
  assert.equal(resolveVaultPath({ vaultFile: join(repo, 'custom.vault') }), join(repo, 'custom.vault'));
});

test('CLI secret set/get/list/remove never prints the value unless --reveal is explicit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'thaum-secret-cli-'));
  const vaultFile = join(dir, 'vault.json');
  const env = { ...process.env, SYMBOLIC_VAULT_PASSPHRASE: 'cli-passphrase' };
  const run = (args: string[], input?: string) => spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8', cwd: root, env, ...(input !== undefined ? { input } : {}),
  });
  const set = run(['secret', 'set', 'git-ssh', '--kind', 'ssh-password', '--vault', vaultFile, '--stdin'], 'ssh-password-value\n');
  assert.equal(set.status, 0, set.stderr);
  assert.match(set.stdout, /stored secret "git-ssh" \(ssh-password, user\) encrypted/);
  assert.equal(set.stdout.includes('ssh-password-value'), false);
  assert.equal(set.stderr.includes('ssh-password-value'), false);

  const get = run(['secret', 'get', 'git-ssh', '--vault', vaultFile]);
  assert.equal(get.status, 0, get.stderr);
  assert.match(get.stdout, /use --reveal to print it/);
  assert.equal(get.stdout.includes('ssh-password-value'), false);

  const reveal = run(['secret', 'get', 'git-ssh', '--vault', vaultFile, '--reveal']);
  assert.equal(reveal.status, 0, reveal.stderr);
  assert.equal(reveal.stdout.trim(), 'ssh-password-value');

  const list = run(['secret', 'list', '--vault', vaultFile]);
  assert.equal(list.status, 0);
  assert.match(list.stdout, /^git-ssh\tssh-password\tuser\t/m);
  assert.equal(list.stdout.includes('ssh-password-value'), false);

  const describe = run(['secret', 'describe', '--vault', vaultFile, '--json']);
  assert.equal(describe.status, 0);
  const parsed = JSON.parse(describe.stdout);
  assert.equal(parsed.secretCount, 1);
  assert.equal(JSON.stringify(parsed).includes('ssh-password-value'), false);

  const remove = run(['secret', 'remove', 'git-ssh', '--vault', vaultFile]);
  assert.equal(remove.status, 0);
  const missing = run(['secret', 'get', 'git-ssh', '--vault', vaultFile]);
  assert.notEqual(missing.status, 0);
});
