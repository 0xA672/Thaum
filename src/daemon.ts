// Detached server management: spawn the CLI as a detached child that survives
// terminal exit, and track it through a state file (pid/host/port) plus a log
// file. The child writes its own state file on startup via SYMBOLIC_PID_FILE.
import { spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';

const CLI = process.argv[1]
  ? resolve(process.argv[1])
  : fileURLToPath(new URL('./cli.js', import.meta.url));

const sleep = (ms: number): Promise<void> => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

export function daemonPaths(root: string, opts: Opts = {}): {
  root: string;
  dir: string;
  stateFile: string;
  logFile: string;
} {
  const rootAbs = resolve(root || process.cwd());
  const dir = config.journalDir
    ? resolve(rootAbs, config.journalDir)
    : join(rootAbs, '.thaum');
  const stateFile = opts.pidFile
    ? resolve(rootAbs, opts.pidFile)
    : config.pidFile
      ? resolve(rootAbs, config.pidFile)
      : join(dir, 'serve.json');
  const logFile = opts.logFile
    ? resolve(rootAbs, opts.logFile)
    : config.logFile
      ? resolve(rootAbs, config.logFile)
      : join(dir, 'serve.log');
  return { root: rootAbs, dir, stateFile, logFile };
}

export function readDaemonState(file: string): Record<string, any> | null {
  try {
    const state = JSON.parse(readFileSync(file, 'utf8'));
    return state && Number.isFinite(state.pid) && state.pid > 0 ? state : null;
  } catch {
    return null;
  }
}

export function isRunning(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function writeStateAtomic(file: string, state: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmp, file);
}

export function recordRunning(meta: Record<string, any> = {}) {
  const file = process.env.SYMBOLIC_PID_FILE;
  if (!file) return;
  try {
    writeStateAtomic(file, {
      pid: process.pid,
      host: meta.host,
      port: meta.port,
      root: meta.root,
      startedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error(`[symbolic] cannot write daemon pid file: ${(err as Error).message}`);
  }
}

export function clearRunningState() {
  const file = process.env.SYMBOLIC_PID_FILE;
  if (!file) return;
  const state = readDaemonState(file);
  if (state && state.pid === process.pid) {
    try {
      unlinkSync(file);
    } catch {
      /* already gone */
    }
  }
}

/**
 * The last 2 KB of the log, read by seeking rather than loading the file.
 *
 * The daemon's log grows for the life of the process, and this runs on the
 * readiness path; reading megabytes to show 2000 characters is pure waste.
 */
function tail(file: string): string {
  const want = 2048;
  let fd: number | null = null;
  try {
    const size = statSync(file).size;
    const start = Math.max(0, size - want);
    const length = size - start;
    if (length <= 0) return '';
    const buf = Buffer.alloc(length);
    fd = openSync(file, 'r');
    readSync(fd, buf, 0, length, start);
    return buf.toString('utf8').slice(-2000);
  } catch {
    return '';
  } finally {
    if (fd != null) { try { closeSync(fd); } catch { /* already closed */ } }
  }
}

function waitReady(
  child: import('node:child_process').ChildProcess,
  paths: { stateFile: string; logFile: string },
): Promise<Record<string, any>> {
  return new Promise((resolvePromise, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      clearInterval(poll);
      child.off('exit', onExit);
      child.off('error', onError);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const done = (state: Record<string, any>) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(state);
    };
    const timer = setTimeout(
      () => fail(new Error(
        `server did not become ready within 10s; see ${paths.logFile}\n${tail(paths.logFile)}`,
      )),
      10000,
    );
    const poll = setInterval(() => {
      const state = readDaemonState(paths.stateFile);
      if (state && state.pid === child.pid) done(state);
    }, 100);
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => fail(new Error(
      `server exited before ready (code ${code ?? 'null'}, signal ${signal ?? 'none'}); see ${paths.logFile}\n${tail(paths.logFile)}`,
    ));
    const onError = (err: Error) => fail(err);
    child.once('exit', onExit);
    child.once('error', onError);
  });
}

export async function startDaemon(opts: Opts = {}) {
  const paths = daemonPaths(opts.root ?? process.cwd(), opts);
  const existing = readDaemonState(paths.stateFile);
  if (existing && isRunning(existing.pid)) {
    return { already: true, state: existing, paths };
  }
  if (existing || existsSync(paths.stateFile)) {
    try {
      unlinkSync(paths.stateFile);
    } catch {
      /* stale file already gone */
    }
  }
  mkdirSync(dirname(paths.logFile), { recursive: true });
  const logFd = openSync(paths.logFile, 'a');
  let child;
  try {
    child = spawn(process.execPath, [
      CLI,
      'serve',
      '--root',
      paths.root,
      '--host',
      String(opts.host ?? config.host),
      '--port',
      String(opts.port ?? config.port),
    ], {
      cwd: paths.root,
      env: {
        ...process.env,
        SYMBOLIC_CONFIG: config.configFile,
        SYMBOLIC_DAEMON_CHILD: '1',
        SYMBOLIC_PID_FILE: paths.stateFile,
        SYMBOLIC_LOG_FILE: paths.logFile,
      },
      detached: true,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
    });
  } catch (err) {
    closeSync(logFd);
    throw err;
  }
  closeSync(logFd);
  if (!child.pid) {
    child.once('error', () => {});
    try {
      child.kill('SIGTERM');
    } catch {
      /* no process */
    }
    throw new Error('could not spawn the server process');
  }
  try {
    const state = await waitReady(child, paths);
    child.unref();
    return { already: false, state, paths };
  } catch (err) {
    try {
      child.kill('SIGTERM');
    } catch {
      /* no process */
    }
    try {
      child.unref();
    } catch {
      /* no handle */
    }
    throw err;
  }
}

function kill(pid: number, signal?: NodeJS.Signals): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw err;
  }
}

export async function stopDaemon(opts: Opts = {}) {
  const paths = daemonPaths(opts.root ?? process.cwd(), opts);
  const state = readDaemonState(paths.stateFile);
  if (!state) return { found: false, stopped: false, paths };
  if (!isRunning(state.pid)) {
    try {
      unlinkSync(paths.stateFile);
    } catch {
      /* stale file already gone */
    }
    return { found: true, stopped: false, stale: true, state, paths };
  }
  kill(state.pid, 'SIGTERM');
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && isRunning(state.pid)) {
    await sleep(100);
  }
  let forced = false;
  if (isRunning(state.pid)) {
    forced = true;
    kill(state.pid, 'SIGKILL');
    await sleep(200);
  }
  const stopped = !isRunning(state.pid);
  if (stopped) {
    try {
      unlinkSync(paths.stateFile);
    } catch {
      /* already gone */
    }
  }
  return { found: true, stopped, forced, stale: false, state, paths };
}

export function daemonStatus(opts: Opts = {}) {
  const paths = daemonPaths(opts.root ?? process.cwd(), opts);
  const state = readDaemonState(paths.stateFile);
  if (!state) return null;
  return { state, running: isRunning(state.pid), paths };
}
