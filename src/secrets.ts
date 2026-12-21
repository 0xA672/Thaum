// Encrypted credential vault.
//
// Secrets (git SSH passwords, key passphrases, API tokens, ...) are encrypted
// with AES-256-GCM before touching disk. The vault file holds ciphertext and
// non-secret metadata only; the key comes from a passphrase environment
// variable (scrypt) or a 0600 key file outside the project. Values are never
// logged, included in config output, or returned by list/describe helpers.

import {
  createCipheriv, createDecipheriv, randomBytes, scryptSync, createHash,
} from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Opts } from './types.js';

export type SecretKind = 'password' | 'token' | 'api-key' | 'ssh-password' | 'ssh-key-passphrase' | 'custom';
export type SecretScope = 'user' | 'project';

export interface SecretMeta {
  name: string;
  kind: SecretKind;
  scope: SecretScope;
  createdAt: string;
  updatedAt: string;
  algorithm: 'aes-256-gcm';
}

export interface SecretStoreOptions {
  vaultFile?: string;
  keyFile?: string;
  root?: string;
  home?: string;
  env?: Record<string, string | undefined>;
  passphrase?: string;
  passphraseEnv?: string;
  masterKey?: Buffer;
  scope?: SecretScope;
  kind?: string;
}

export interface VaultDescription {
  path: string;
  exists: boolean;
  mode: string | null;
  kdf: 'scrypt' | 'raw' | null;
  keySource: string;
  secretCount: number;
  secrets: Array<Omit<SecretMeta, 'algorithm'>>;
}

export class SecretError extends Error {
  code: string;
  constructor(message: string, code = 'secret_error') {
    super(message);
    this.name = 'SecretError';
    this.code = code;
  }
}

interface CipherRecord {
  iv: string;
  tag: string;
  data: string;
}

interface SecretRecord extends SecretMeta, CipherRecord {}

interface VaultFile {
  version: 1;
  kdf: 'scrypt' | 'raw';
  salt?: string;
  n?: number;
  r?: number;
  p?: number;
  check: CipherRecord;
  secrets: Record<string, SecretRecord>;
}

const DEFAULT_PASSPHRASE_ENV = 'SYMBOLIC_VAULT_PASSPHRASE';
const KINDS = new Set<SecretKind>(['password', 'token', 'api-key', 'ssh-password', 'ssh-key-passphrase', 'custom']);

function expandHome(raw: string): string {
  if (raw === '~') return homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(homedir(), raw.slice(2));
  return raw;
}

function normalizeKind(raw: unknown): SecretKind {
  const value = String(raw ?? 'password').trim().toLowerCase();
  if (value === 'ssh' || value === 'ssh_pass' || value === 'git-ssh') return 'ssh-password';
  if (value === 'ssh-passphrase' || value === 'ssh_key_passphrase' || value === 'ssh-key') return 'ssh-key-passphrase';
  if (value === 'api_key' || value === 'apikey') return 'api-key';
  return KINDS.has(value as SecretKind) ? value as SecretKind : 'custom';
}

function validateName(raw: unknown): string {
  const name = String(raw ?? '').trim();
  if (!name) throw new SecretError('secret name is required', 'invalid_name');
  if (name.length > 128) throw new SecretError('secret name is too long (max 128)', 'invalid_name');
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new SecretError('secret name contains control characters', 'invalid_name');
  return name;
}

function passphraseOf(options: SecretStoreOptions): { value: string; source: string } | null {
  if (typeof options.passphrase === 'string' && options.passphrase) {
    return { value: options.passphrase, source: 'passphrase option' };
  }
  const env = options.env ?? process.env;
  const configured = options.passphraseEnv || DEFAULT_PASSPHRASE_ENV;
  const names = [configured, 'SYMBOLIC_VAULT_PASSPHRASE', 'THAUM_VAULT_PASSPHRASE'];
  for (const name of names) {
    if (name && typeof env[name] === 'string' && env[name]) {
      return { value: env[name] as string, source: `environment variable ${name}` };
    }
  }
  return null;
}

/** Resolve where this request's vault lives (user home by default). */
export function resolveVaultPath(options: SecretStoreOptions = {}): string {
  if (options.vaultFile) return resolve(expandHome(String(options.vaultFile)));
  const scope = options.scope === 'project' ? 'project' : 'user';
  if (scope === 'project') {
    const root = options.root ? resolve(String(options.root)) : '';
    if (!root) throw new SecretError('project-scoped secrets need a root directory', 'no_root');
    return join(root, '.thaum', 'secrets.vault.json');
  }
  const home = options.home ?? (options.env ?? process.env).HOME ?? (options.env ?? process.env).USERPROFILE ?? homedir();
  return join(home, '.thaum', 'secrets.vault.json');
}

function keyFilePath(vaultPath: string, options: SecretStoreOptions): string {
  if (options.keyFile) return resolve(expandHome(String(options.keyFile)));
  return join(dirname(vaultPath), 'vault.key');
}

function readOrCreateKeyFile(path: string, create: boolean): Buffer | null {
  if (existsSync(path)) {
    try {
      const raw = readFileSync(path, 'utf8').trim();
      const key = Buffer.from(raw, 'base64');
      if (key.length !== 32) throw new SecretError(`vault key file ${path} is invalid (expected 32 bytes)`, 'bad_key');
      return key;
    } catch (err) {
      if (err instanceof SecretError) throw err;
      throw new SecretError(`cannot read vault key file ${path}: ${(err as Error).message}`, 'bad_key');
    }
  }
  if (!create) return null;
  const key = randomBytes(32);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try { chmodSync(dirname(path), 0o700); } catch { /* Windows may not support POSIX modes */ }
  writeFileSync(path, `${key.toString('base64')}\n`, { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* Windows may not support POSIX modes */ }
  return key;
}

function encryptWith(key: Buffer, plaintext: string): CipherRecord {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
}

function decryptWith(key: Buffer, record: CipherRecord): string {
  try {
    const iv = Buffer.from(String(record.iv), 'base64');
    const tag = Buffer.from(String(record.tag), 'base64');
    const data = Buffer.from(String(record.data), 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    throw new SecretError('could not decrypt the vault: wrong passphrase/key, or the vault was tampered with', 'decrypt_failed');
  }
}

function scryptKey(passphrase: string, salt: Buffer, n: number, r: number, p: number): Buffer {
  return scryptSync(passphrase, salt, 32, { N: n, r, p, maxmem: 128 * 1024 * 1024 });
}

function deriveVaultKey(vault: VaultFile, options: SecretStoreOptions, vaultPath: string, create: boolean): { key: Buffer; keySource: string } {
  if (vault.kdf === 'scrypt') {
    const pass = passphraseOf(options);
    if (!pass) {
      throw new SecretError(
        `vault ${vaultPath} is passphrase-protected; set ${options.passphraseEnv || DEFAULT_PASSPHRASE_ENV} (or SYMBOLIC_VAULT_PASSPHRASE / THAUM_VAULT_PASSPHRASE)`,
        'passphrase_required',
      );
    }
    const salt = Buffer.from(String(vault.salt ?? ''), 'base64');
    const n = Number(vault.n) || 16384;
    const r = Number(vault.r) || 8;
    const p = Number(vault.p) || 1;
    return { key: scryptKey(pass.value, salt, n, r, p), keySource: pass.source };
  }
  if (options.masterKey) {
    const key = createHash('sha256').update(options.masterKey).digest();
    return { key, keySource: 'masterKey option' };
  }
  const keyPath = keyFilePath(vaultPath, options);
  const key = readOrCreateKeyFile(keyPath, create);
  if (!key) throw new SecretError(`vault key file ${keyPath} is missing`, 'key_missing');
  return { key, keySource: `key file ${keyPath} (0600)` };
}

function newVault(key: Buffer): VaultFile {
  return {
    version: 1,
    kdf: 'raw',
    secrets: {},
    check: encryptWith(key, 'thaum-vault-v1'),
  };
}

function validateVault(raw: unknown, path: string): VaultFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SecretError(`vault ${path} is malformed (not an object)`, 'bad_vault');
  }
  const v = raw as Record<string, unknown>;
  if (v.version !== 1) throw new SecretError(`vault ${path} has unsupported version ${String(v.version)}`, 'bad_vault');
  if (v.kdf !== 'scrypt' && v.kdf !== 'raw') throw new SecretError(`vault ${path} has unsupported kdf`, 'bad_vault');
  if (!v.check || typeof v.check !== 'object') throw new SecretError(`vault ${path} is missing its integrity check`, 'bad_vault');
  const secrets = v.secrets && typeof v.secrets === 'object' && !Array.isArray(v.secrets)
    ? v.secrets as Record<string, SecretRecord>
    : {};
  return { ...(v as unknown as VaultFile), secrets };
}

function readVaultFile(path: string): VaultFile | null {
  if (!existsSync(path)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new SecretError(`vault ${path} is not valid JSON: ${(err as Error).message}`, 'bad_vault');
  }
  return validateVault(parsed, path);
}

function writeVaultFile(path: string, vault: VaultFile): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try { chmodSync(dirname(path), 0o700); } catch { /* Windows may not support POSIX modes */ }
  const tmp = join(dirname(path), `.vault-${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(vault, null, 2)}\n`, { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* Windows may not support POSIX modes */ }
    renameSync(tmp, path);
    try { chmodSync(path, 0o600); } catch { /* Windows may not support POSIX modes */ }
  } catch (err) {
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* ignore */ }
    throw new SecretError(`cannot write vault ${path}: ${(err as Error).message}`, 'write_failed');
  }
}

function openVault(options: SecretStoreOptions, create: boolean): { path: string; vault: VaultFile; key: Buffer; keySource: string } | null {
  const path = resolveVaultPath(options);
  let vault = readVaultFile(path);
  let key: Buffer;
  let keySource: string;
  if (!vault) {
    if (!create) return null;
    const pass = passphraseOf(options);
    if (pass) {
      const salt = randomBytes(16);
      const n = 16384;
      const r = 8;
      const p = 1;
      key = scryptKey(pass.value, salt, n, r, p);
      keySource = pass.source;
      vault = {
        version: 1,
        kdf: 'scrypt',
        salt: salt.toString('base64'),
        n, r, p,
        check: encryptWith(key, 'thaum-vault-v1'),
        secrets: {},
      };
    } else if (options.masterKey) {
      key = createHash('sha256').update(options.masterKey).digest();
      keySource = 'masterKey option';
      vault = newVault(key);
    } else {
      const keyPath = keyFilePath(path, options);
      const fileKey = readOrCreateKeyFile(keyPath, true)!;
      key = fileKey;
      keySource = `key file ${keyPath} (0600)`;
      vault = newVault(key);
    }
  } else {
    const derived = deriveVaultKey(vault, options, path, create);
    key = derived.key;
    keySource = derived.keySource;
    const marker = decryptWith(key, vault.check);
    if (marker !== 'thaum-vault-v1') {
      throw new SecretError('vault integrity check failed', 'decrypt_failed');
    }
  }
  return { path, vault, key, keySource };
}

/** Store or replace one encrypted secret. Returns non-secret metadata. */
export function storeSecret(nameRaw: string, value: string, options: SecretStoreOptions = {}): SecretMeta {
  const name = validateName(nameRaw);
  if (typeof value !== 'string' || value.length === 0) {
    throw new SecretError('secret value is empty', 'empty_value');
  }
  const opened = openVault(options, true)!;
  const existing = opened.vault.secrets[name];
  const now = new Date().toISOString();
  const meta: SecretMeta = {
    name,
    kind: normalizeKind(options.kind ?? existing?.kind),
    scope: options.scope === 'project' || existing?.scope === 'project' ? 'project' : 'user',
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    algorithm: 'aes-256-gcm',
  };
  const cipher = encryptWith(opened.key, value);
  opened.vault.secrets[name] = { ...meta, ...cipher };
  writeVaultFile(opened.path, opened.vault);
  return meta;
}

/** Read and decrypt a secret; null means it is not stored. */
export function getSecret(nameRaw: string, options: SecretStoreOptions = {}): string | null {
  const name = validateName(nameRaw);
  const opened = openVault(options, false);
  if (!opened) return null;
  const record = opened.vault.secrets[name];
  if (!record) return null;
  return decryptWith(opened.key, record);
}

export function hasSecret(nameRaw: string, options: SecretStoreOptions = {}): boolean {
  const name = validateName(nameRaw);
  const path = resolveVaultPath(options);
  const vault = readVaultFile(path);
  return !!vault && Object.prototype.hasOwnProperty.call(vault.secrets, name);
}

export function deleteSecret(nameRaw: string, options: SecretStoreOptions = {}): boolean {
  const name = validateName(nameRaw);
  const opened = openVault(options, false);
  if (!opened) return false;
  if (!Object.prototype.hasOwnProperty.call(opened.vault.secrets, name)) return false;
  delete opened.vault.secrets[name];
  writeVaultFile(opened.path, opened.vault);
  return true;
}

function metaOf(record: SecretRecord): SecretMeta {
  return {
    name: record.name,
    kind: record.kind,
    scope: record.scope,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    algorithm: 'aes-256-gcm',
  };
}

/** List secret names and metadata only; values and ciphertext are omitted. */
export function listSecrets(options: SecretStoreOptions = {}): SecretMeta[] {
  const path = resolveVaultPath(options);
  const vault = readVaultFile(path);
  if (!vault) return [];
  return Object.values(vault.secrets).map(metaOf).sort((a, b) => a.name.localeCompare(b.name));
}

/** Describe the vault store without decrypting or printing values. */
export function describeVault(options: SecretStoreOptions = {}): VaultDescription {
  const path = resolveVaultPath(options);
  const exists = existsSync(path);
  let mode: string | null = null;
  if (exists) {
    try { mode = (statSync(path).mode & 0o777).toString(8).padStart(4, '0'); } catch { mode = null; }
  }
  let vault: VaultFile | null = null;
  let readError: string | null = null;
  try {
    vault = readVaultFile(path);
  } catch (err) {
    readError = (err as Error).message;
  }
  const pass = passphraseOf(options);
  const keyFile = keyFilePath(path, options);
  const keySource = pass
    ? pass.source
    : options.masterKey
      ? 'masterKey option'
      : existsSync(keyFile) ? `key file ${keyFile} (0600)` : 'not created yet';
  return {
    path,
    exists,
    mode,
    kdf: vault?.kdf ?? null,
    keySource,
    secretCount: vault ? Object.keys(vault.secrets).length : 0,
    secrets: vault
      ? Object.values(vault.secrets).map((r) => ({
        name: r.name, kind: r.kind, scope: r.scope, createdAt: r.createdAt, updatedAt: r.updatedAt,
      })).sort((a, b) => a.name.localeCompare(b.name))
      : [],
    ...(readError ? { error: readError } as any : {}),
  };
}

/** Resolve vault options from ambient config / CLI options. */
export function secretOptionsFromConfig(opts: Opts = {}, overrides: SecretStoreOptions = {}): SecretStoreOptions {
  return {
    vaultFile: overrides.vaultFile ?? (opts.vaultFile ? String(opts.vaultFile) : undefined),
    keyFile: overrides.keyFile ?? (opts.vaultKeyFile ? String(opts.vaultKeyFile) : undefined),
    root: overrides.root ?? (opts.root ? String(opts.root) : undefined),
    passphraseEnv: overrides.passphraseEnv ?? (opts.vaultPassphraseEnv ? String(opts.vaultPassphraseEnv) : undefined),
    scope: overrides.scope ?? (opts.secretScope === 'project' ? 'project' : undefined),
    kind: overrides.kind,
    home: overrides.home,
    env: overrides.env,
    passphrase: overrides.passphrase,
    masterKey: overrides.masterKey,
  };
}

export function redactSecretValue(value: unknown): string {
  return value ? '*** (stored encrypted)' : '(empty)';
}
