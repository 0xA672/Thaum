import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { packageRoot } from '../src/paths.js';
import { createAppServer } from '../src/server.js';
import { VERSION as MCP_VERSION } from '../src/mcp.js';

const root = packageRoot();
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = (probe.address() as import('node:net').AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });
}

/** Spawn a process that prints the startup banner, then kill it. */
async function bannerVersion(script: string, args: string[]): Promise<string> {
  const port = await freePort();
  const isCli = script.endsWith('cli.js');
  const child = spawn(process.execPath, [script, ...(isCli ? [...args, '--port', String(port)] : args)], {
    cwd: root,
    env: { ...process.env, SYMBOLIC_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      if (err) {
        reject(err);
        return;
      }
      const m = /^\[symbolic\] Thaum (\S+) listening on /m.exec(stdout);
      if (m) resolve(m[1]!);
      else reject(new Error(`no banner in stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`));
    };
    const timer = setTimeout(() => {
      finish(new Error(`banner timeout; stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`));
    }, 8000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (/^\[symbolic\] Thaum \S+ listening on /m.test(stdout)) finish();
    });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => finish(err));
    child.on('exit', (code) => {
      if (!settled) finish(new Error(`exited ${code} before banner; stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`));
    });
  });
}

test('package.json is the single source of truth for the version', async () => {
  assert.equal(typeof pkg.version, 'string');
  assert.ok(pkg.version.length > 0);

  // Health and readiness advertise the package version.
  const server = createAppServer({ log: false, port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  try {
    const health = await (await fetch(`${base}/health`)).json() as Record<string, any>;
    const ready = await (await fetch(`${base}/readyz`)).json() as Record<string, any>;
    assert.equal(health.version, pkg.version);
    assert.equal(ready.version, pkg.version);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // MCP initialize serverInfo advertises the same version.
  assert.equal(MCP_VERSION, pkg.version);
  const mcp = join(root, 'dist', 'src', 'mcp.js');
  const init = spawnSync(process.execPath, [mcp], {
    input: `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
    })}\n`,
    encoding: 'utf8',
    cwd: root,
  });
  assert.equal(init.status, 0, init.stderr);
  const first = JSON.parse(init.stdout.trim().split('\n')[0]);
  assert.equal(first.result.serverInfo.version, pkg.version);

  // CLI --version, CLI serve banner, and direct server banner all agree.
  const cli = join(root, 'dist', 'src', 'cli.js');
  const ver = spawnSync(process.execPath, [cli, '--version'], { encoding: 'utf8', cwd: root });
  assert.equal(ver.status, 0, ver.stderr);
  assert.equal(ver.stdout.trim(), pkg.version);

  assert.equal(await bannerVersion(join(root, 'dist', 'src', 'server.js'), []), pkg.version);
  assert.equal(await bannerVersion(cli, ['serve']), pkg.version);
});
