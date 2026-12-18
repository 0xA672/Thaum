#!/usr/bin/env node
// Thaum CLI. Pure reuse of the same modules the server uses, so a diff can be
// inspected, reviewed, normalized, reversed, undone or applied without a
// harness.
//
//   thaum serve [--port 8787] [--host 127.0.0.1]
//   thaum apply patch.diff [--root .] [--dry-run] [--prefer patch|edit|bash]
//                          [--print-diff] [--json] [--force]
//   thaum reverse patch.diff [--json]
//   thaum undo [--apply] [--root .] [--json]
//   thaum recover [--root .]
//   thaum normalize messy.txt [--explain]
//   thaum parse patch.diff [--explain] [--json]
//   thaum review patch.diff [--json]
//   thaum init
//   thaum --print-config | --version

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { config, MODELS } from './config.js';
import { repoFile } from './paths.js';
import { normalizeText } from './normalize.js';
import { parseAny } from './diff-parser.js';
import { planCalls, canonicalPatch, toUnified, DEFAULT_TOOLS } from './tool-adapter.js';
import type { PlanResult } from './tool-adapter.js';

/** argv after parsing: `_` is always present, so commands index it directly. */
type ParsedArgs = Opts & { _: string[] };
import { reviewOps, reviewText } from './review.js';
import { auditOps } from './safety.js';
import { reverseOps } from './reverse.js';
import { applyOpsToDisk, recoverLast, auditJournal, journalEntries, replayJournal } from './apply.js';
import {
  resolveUnresolved, applySelections, selectFromPicks, describeQuestions, unresolvedOps,
} from './resolve.js';
import { lastConfirmed, rememberApplied, confirmAllPending, undoTargets } from './history.js';
import { summary as metricsSummary, auditMetrics, recordFeedback } from './metrics.js';
import { propose, accept, learnText } from './learn.js';
import { createAppServer } from './server.js';
import { pickFreePort, portCandidates } from './ports.js';
import { recordRunning } from './daemon.js';

const pkg = JSON.parse(readFileSync(repoFile('package.json'), 'utf8'));

const HELP = `thaum ${pkg.version} - deterministic diff -> harness tool calls

usage:
  thaum serve [--port N] [--host H]       start the OpenAI-compatible server
  thaum apply <file|-> [options]          parse, review and apply a diff on disk
  thaum reverse <file|->                  print the reverse patch
  thaum undo [--apply]                    invert the last confirmed patch
  thaum recover                           restore the last apply from the journal
  thaum audit                             verify the journal and metrics hash chains
  thaum replay                            re-derive every journaled edit from its backup
  thaum stats [--json]                    show the local metrics ledger summary
  thaum learn [--dry-run|--accept N]      propose config changes from the ledger
  thaum feedback ok|bad                   tag this install's last verdict
  thaum normalize <file|-> [--explain]    print the cleaned-up diff
  thaum parse <file|-> [--explain]        print format, ops and planned calls
  thaum review <file|->                   deterministic lint of the diff
  thaum init                              scaffold thaum.json and .gitignore
  thaum --print-config                    show effective configuration
  thaum --version

options:
  --root <dir>      repository root (also accepts absolute paths inside it)
  --prefer <mode>   auto | patch | edit | bash
  --dry-run         parse and plan, do not write
  --print-diff      print a git-apply-able unified diff instead of writing
  --apply           with undo: write the inverse to disk
  --json            machine-readable output
  --explain         include normalization decisions
  --force           apply despite review errors, and allow overwriting files
  --pick <path>     answer "which file?" when a pathless diff matches several
  --expect-hash <path>=<sha1>
                    refuse to write unless the file still has those bytes
                    (path=absent asserts the file must not exist yet)
  --actor <name>    who is applying this (recorded in the journal)
  --request <label> the request this edit serves (recorded in the journal)
  -h, --help        this text`;

function parseArgs(argv: string[]): ParsedArgs {
  const opts: ParsedArgs = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--root') opts.root = argv[++i];
    else if (a === '--prefer') opts.prefer = argv[++i];
    else if (a === '--port') opts.port = Number(argv[++i]);
    else if (a === '--host') opts.host = argv[++i];
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--print-diff') opts.printDiff = true;
    else if (a === '--apply') opts.apply = true;
    else if (a === '--accept') opts.accept = Number(argv[++i]);
    else if (a === '--min-evidence') opts.minEvidence = Number(argv[++i]);
    else if (a === '--json') opts.json = true;
    else if (a === '--explain') opts.explain = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--actor') opts.actor = argv[++i];
    else if (a === '--request') opts.request = argv[++i];
    else if (a === '--expect-hash') {
      opts.expect = opts.expect || [];
      opts.expect.push(argv[++i]);
    }
    else if (a === '--pick') {
      opts.pick = opts.pick || [];
      opts.pick.push(argv[++i]);
    }
    else if (a === '--print-config') opts.printConfig = true;
    else if (a === '-v' || a === '--version') opts.version = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else opts._.push(a);
  }
  return opts;
}

function readInput(file: unknown): string {
  if (!file || file === '-') return readFileSync(0, 'utf8');
  return readFileSync(resolve(String(file)), 'utf8');
}

/**
 * `--expect-hash path=sha1` (repeatable). The value is the sha1 of the bytes the
 * plan was written against; `path=absent` asserts the file must not exist yet.
 */
function expectationEntries(opts: ParsedArgs): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of opts.expect || []) {
    const s = String(raw || '');
    const at = s.lastIndexOf('=');
    if (at <= 0) fail(`--expect-hash needs path=sha1 or path=absent (got "${s}")`, 2);
    const path = s.slice(0, at).replace(/\\/g, '/').replace(/^\.\//, '');
    const want = s.slice(at + 1).trim().toLowerCase();
    if (!want) fail(`--expect-hash needs a hash for ${path} (or \`absent\`)`, 2);
    out.set(path, want);
  }
  return out;
}

function fail(message: unknown, code = 1): never {
  process.stderr.write(`thaum: ${message}\n`);
  process.exit(code);
}

function effectiveConfig(opts: Opts): Opts {
  return {
    ...config,
    ...(opts.root ? { root: opts.root } : {}),
    ...(opts.prefer ? { prefer: opts.prefer } : {}),
  };
}

const countLines = (value: unknown): number => (value ? String(value).split('\n').length : 0);

/** Collapse a value to one readable line, truncated at `max`. */
const oneLine = (value: unknown, max = 90): string => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

/** One planned call in the words a person would use. */
function describeCall(name: string, args: Record<string, unknown>): string {
  const path = args.path ?? args.file_path ?? args.file;
  const where = path ? String(path) : '(no path)';
  switch (name) {
    case 'edit':
      return `edit ${where} — replace ${countLines(args.oldString)} line(s) with ${countLines(args.newString)}`;
    case 'write':
      return `write ${where} — ${countLines(args.content)} line(s)`;
    case 'read':
      return `read ${where}`;
    case 'list':
      return `list ${oneLine(args.path ?? args.dir ?? '.')}`;
    case 'glob':
      return `find files matching ${oneLine(args.pattern)}`;
    case 'grep':
      return `search for ${oneLine(args.pattern)}`;
    case 'bash':
      return `bash: ${oneLine(args.command)}`;
    case 'patch':
    case 'apply_patch':
      return `patch — ${countLines(args.patchText ?? args.patch)} line(s) of unified diff`;
    default:
      return `${name} ${oneLine(JSON.stringify(args), 120)}`;
  }
}

function planLines(parsed: ParseResult, plan: PlanResult): string {
  const ops = parsed.ops.length;
  const calls = plan.calls.length;
  const lines = [
    `format: ${parsed.format}  ops: ${ops}  strategy: ${plan.strategy}`,
    `plan: ${calls} call${calls === 1 ? '' : 's'}${ops ? ` for ${ops} operation${ops === 1 ? '' : 's'}` : ''}`,
  ];
  for (const c of plan.calls) lines.push(`  ${describeCall(c.name, c.args)}`);
  for (const w of parsed.warnings) lines.push(`warning: ${w}`);
  for (const n of plan.notes) lines.push(`note: ${n}`);
  return lines.join('\n');
}

function cmdApply(opts: ParsedArgs) {
  const file = opts._[1];
  if (!file) fail('apply needs a patch file, or `-` to read stdin');
  const cfg = effectiveConfig(opts);
  const raw = readInput(file);
  const parsed = parseAny(normalizeText(raw, cfg), cfg);
  if (!parsed.ops.length) {
    fail(
      'no hunks found in that input — send a unified diff, a search/replace block, '
      + 'or hunks under a `File: <path>` header (`thaum parse` shows what I read)',
    );
  }

  // A hunk pasted without a path is located by its content. Several matches need
  // an explicit --pick, so a script can never edit the wrong file.
  let ops = parsed.ops;
  if (unresolvedOps(ops).length) {
    const res = resolveUnresolved(ops, { opts: { ...cfg, root: opts.root || cfg.root } });
    for (const w of res.warnings) process.stderr.write(`note: ${w}\n`);
    for (const u of res.unresolved) process.stderr.write(`note: could not locate the change target: ${u.reason}\n`);
    if (res.questions.length) {
      const chosen = selectFromPicks(opts.pick || [], res.questions);
      if (!chosen.size) {
        process.stderr.write(`${describeQuestions(res.questions)}\n`);
        fail('the patch matches more than one place; re-run with --pick <path> (or add a `File: <path>` header)', 2);
      }
      const selected = applySelections(ops, res.questions, chosen);
      for (const w of selected.warnings) process.stderr.write(`note: ${w}\n`);
      ops = selected.ops;
    } else {
      ops = res.ops;
    }
    if (unresolvedOps(ops).length) {
      fail('could not tell which file to edit; add a `File: <path>` header above the diff', 2);
    }
  }
  if (!ops.length) fail('nothing to apply after resolving the patch');

  const report = reviewOps(ops, cfg);
  const audit = auditOps(ops, cfg);
  for (const w of audit.warnings) process.stderr.write(`warning: ${w}\n`);
  const plan = planCalls(ops, DEFAULT_TOOLS, cfg);

  if (opts.printDiff) {
    const notes: string[] = [];
    process.stdout.write(toUnified(ops, notes));
    for (const n of [...notes, ...parsed.warnings]) process.stderr.write(`note: ${n}\n`);
    return;
  }

  if (!report.ok && !opts.force) {
    process.stderr.write(`${reviewText(report)}\n`);
    fail('review found problems; re-run with --force to apply anyway', 2);
  }
  if (audit.blocking.length && !opts.force) {
    fail(`refusing to write: ${audit.blocking.join('; ')}`, 2);
  }

  const root = opts.root || cfg.root || process.cwd();
  const result = applyOpsToDisk(ops, {
    root,
    dryRun: opts.dryRun === true,
    force: opts.force === true,
    fuzzy: cfg.fuzzyReanchor === true,
    expectHashes: expectationEntries(opts),
    actor: opts.actor == null ? 'cli' : String(opts.actor),
    request: opts.request == null ? null : String(opts.request),
  });

  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ format: parsed.format, ops, plan, review: report, audit, result }, null, 2)}\n`);
  } else {
    process.stdout.write(`${planLines(parsed, plan)}\n`);
    const verb = (action: unknown, dry: boolean): string => {
      const a = String(action);
      if (a === 'edit') return dry ? 'would edit' : 'edited';
      if (a === 'create') return dry ? 'would create' : 'created';
      if (a === 'write') return dry ? 'would write' : 'wrote';
      if (a === 'delete') return dry ? 'would delete' : 'deleted';
      if (a === 'rename') return dry ? 'would rename' : 'renamed';
      if (a === 'already-applied') return 'already up to date';
      if (a === 'would-edit') return 'would edit (file missing)';
      return dry ? `would ${a}` : a;
    };
    let unchanged = 0;
    for (const r of result.results) {
      if (r.action === 'already-applied') unchanged += 1;
      const target = r.path || `${r.from} → ${r.to}`;
      const hunks = Number(r.hunks) > 0 ? ` (${r.hunks} hunk${Number(r.hunks) === 1 ? '' : 's'})` : '';
      process.stdout.write(`  ${verb(r.action, opts.dryRun === true)} ${target}${hunks}\n`);
    }
    for (const e of result.errors) process.stderr.write(`error: ${e}\n`);
    const summary = `${opts.dryRun ? 'would apply' : 'applied'} ${result.applied} change${result.applied === 1 ? '' : 's'} under ${root}`;
    process.stdout.write(`${summary}${unchanged ? `, ${unchanged} already up to date` : ''}\n`);
  }
  // A conflict is its own outcome: nothing was written because the plan went
  // stale, which a caller must not confuse with a failed apply of a fresh plan.
  if (result.conflicts?.length) process.exit(2);
  if (result.errors.length) process.exit(1);
  if (!opts.dryRun) {
    rememberApplied(parsed.normalized, parsed.ops);
    const mutated = result.results
      .filter((r) => r.action !== 'already-applied' && r.action !== 'would-edit')
      .map((r) => (r.path ?? r.to ?? '') as string)
      .filter((p): p is string => !!p);
    confirmAllPending(mutated);
  }
}

function cmdReverse(opts: ParsedArgs) {
  const file = opts._[1];
  if (!file) fail('reverse needs a file (or - for stdin)');
  const cfg = effectiveConfig(opts);
  const parsed = parseAny(normalizeText(readInput(file), cfg), cfg);
  const reversed = reverseOps(parsed.ops);
  if (!reversed.ops.length) fail(`nothing to reverse\n${reversed.warnings.join('\n')}`);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ ops: reversed.ops, warnings: reversed.warnings }, null, 2)}\n`);
    return;
  }
  process.stdout.write(canonicalPatch(reversed.ops, []));
  for (const w of reversed.warnings) process.stderr.write(`warning: ${w}\n`);
}

function cmdUndo(opts: ParsedArgs) {
  const cfg = effectiveConfig(opts);
  const last = lastConfirmed();
  if (!last) {
    fail('no confirmed patch to undo in this process (set historyFile in thaum.json to persist across runs)');
  }
  const reversed = reverseOps(undoTargets(last).ops);
  if (!reversed.ops.length) fail(`nothing to undo\n${reversed.warnings.join('\n')}`);

  if (opts.apply) {
    const root = opts.root || cfg.root || process.cwd();
    // The transaction being undone is the newest one in the journal: recording
    // it as a parent is what makes "which edit did this undo?" answerable.
    const recent = journalEntries(root);
    const parentTxn = recent.length ? String(recent[recent.length - 1].txn || '') : '';
    const result = applyOpsToDisk(reversed.ops, {
      root,
      force: true,
      fuzzy: cfg.fuzzyReanchor === true,
      actor: opts.actor == null ? 'cli' : String(opts.actor),
      request: opts.request == null ? null : String(opts.request),
      parents: parentTxn ? [parentTxn] : [],
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ ops: reversed.ops, result }, null, 2)}\n`);
    } else {
      for (const r of result.results) process.stdout.write(`  ${r.action} ${r.path || `${r.from} -> ${r.to}`}\n`);
      for (const e of result.errors) process.stderr.write(`error: ${e}\n`);
    }
    if (result.errors.length) process.exit(1);
    return;
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ ops: reversed.ops, warnings: reversed.warnings }, null, 2)}\n`);
    return;
  }
  process.stdout.write(canonicalPatch(reversed.ops, []));
  for (const w of reversed.warnings) process.stderr.write(`warning: ${w}\n`);
}

function cmdRecover(opts: ParsedArgs) {
  const root = opts.root || process.cwd();
  const result = recoverLast(root);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    for (const r of result.results) process.stdout.write(`  ${r.action} ${r.path}\n`);
    for (const e of result.errors) process.stderr.write(`error: ${e}\n`);
    process.stdout.write(`recovered ${result.restored} file(s)${result.txn ? ` from transaction ${result.txn}` : ''}\n`);
  }
  if (result.errors.length) process.exit(1);
}

function cmdAudit(opts: ParsedArgs) {
  const root = opts.root || process.cwd();
  const journal = auditJournal(root);
  const metrics = auditMetrics(root);
  const ok = journal.ok && metrics.ok;
  const entries = journalEntries(root);
  const last = entries.length ? entries[entries.length - 1] : null;
  const lastTxn = last
    ? {
      txn: String(last.txn ?? ''),
      actor: String(last.actor ?? 'unknown'),
      request: last.request == null ? null : String(last.request),
      files: entries.filter((e) => e.txn === last.txn).length,
      at: String(last.at ?? ''),
    }
    : null;
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ ...journal, journal, metrics, ok, lastTxn }, null, 2)}\n`);
  } else {
    process.stdout.write(`journal: ${journal.ok ? `ok (${journal.entries} entries)` : `BROKEN at entry ${journal.at}`}\n`);
    process.stdout.write(`metrics: ${metrics.ok ? `ok (${metrics.entries} entries)` : `BROKEN at entry ${metrics.at}`}\n`);
    if (lastTxn) {
      const request = lastTxn.request ? ` for ${lastTxn.request}` : '';
      process.stdout.write(`last txn: ${lastTxn.txn} by ${lastTxn.actor}${request} (${lastTxn.files} file(s), ${lastTxn.at})\n`);
    }
  }
  if (!ok) process.exit(1);
}

function cmdReplay(opts: ParsedArgs) {
  const cfg = effectiveConfig(opts);
  const root = opts.root || cfg.root || process.cwd();
  const report = replayJournal(root);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (!report.ok) process.exit(1);
    return;
  }
  for (const r of report.rows) {
    const status = r.note ? `skipped (${r.note})` : r.ok ? 'replayed' : 'MISMATCH';
    process.stdout.write(`  ${status} ${r.path} [${r.op}] in ${r.txn}\n`);
  }
  for (const d of report.drift) {
    process.stdout.write(`  drift ${d.path}: the journal says ${d.expected}, the file is ${d.actual ?? '(absent)'}\n`);
  }
  const chain = report.chain ? 'chain ok' : 'CHAIN BROKEN';
  process.stdout.write(
    `${chain}; ${report.txns} transaction(s), ${report.checked} replayed, `
    + `${report.skipped} skipped, ${report.drift.length} drifted\n`,
  );
  if (!report.ok) process.exit(1);
}

function cmdStats(opts: ParsedArgs) {
  const root = opts.root || process.cwd();
  const summary = metricsSummary(root);
  const audit = auditMetrics(root);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ summary, audit }, null, 2)}\n`);
    return;
  }
  process.stdout.write(`metrics: ${summary.entries} row(s) in .thaum/metrics.jsonl (chain ${audit.ok ? 'ok' : 'BROKEN'})\n`);
  for (const row of summary.counts) process.stdout.write(`  ${row.count}\t${row.key}\n`);
}

function cmdLearn(opts: ParsedArgs) {
  const root = opts.root || process.cwd();
  const minEvidence = Number.isFinite(opts.minEvidence) ? opts.minEvidence : undefined;
  if (opts.accept) {
    const signed = accept(root, opts.accept, { minEvidence });
    process.stdout.write(`accepted proposal ${signed.id}: ${signed.key}=${JSON.stringify(signed.value)} -> ${signed.file}\n`);
    return;
  }
  const proposals = propose(root, { minEvidence });
  const total = metricsSummary(root).entries;
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ proposals, total }, null, 2)}\n`);
    return;
  }
  process.stdout.write(`${learnText(proposals, total)}\n`);
}

function cmdFeedback(opts: ParsedArgs) {
  const value = String(opts._[1] || '').toLowerCase();
  if (value !== 'ok' && value !== 'bad') fail("feedback needs 'ok' or 'bad'");
  const root = opts.root || process.cwd();
  recordFeedback(value, 0, root);
  process.stdout.write(`recorded feedback: ${value}\n`);
}

function cmdNormalize(opts: ParsedArgs) {
  const file = opts._[1];
  if (!file) fail('normalize needs a file (or - for stdin)');
  const norm = normalizeText(readInput(file), effectiveConfig(opts));
  process.stdout.write(`${norm.text}\n`);
  if (opts.explain) process.stderr.write(`${JSON.stringify({ stats: norm.stats, warnings: norm.warnings }, null, 2)}\n`);
}

function cmdParse(opts: ParsedArgs) {
  const file = opts._[1];
  if (!file) fail('parse needs a file (or - for stdin)');
  const cfg = effectiveConfig(opts);
  const parsed = parseAny(normalizeText(readInput(file), cfg), { ...cfg, explain: opts.explain });
  const plan = planCalls(parsed.ops, DEFAULT_TOOLS, cfg);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ format: parsed.format, ops: parsed.ops, plan, warnings: parsed.warnings, decisions: parsed.decisions, stats: parsed.stats }, null, 2)}\n`);
    return;
  }
  process.stdout.write(`${planLines(parsed, plan)}\n`);
  if (opts.explain) {
    process.stderr.write(`${JSON.stringify({ decisions: parsed.decisions, stats: parsed.stats }, null, 2)}\n`);
  }
}

function cmdReview(opts: ParsedArgs) {
  const file = opts._[1];
  if (!file) fail('review needs a file (or - for stdin)');
  const cfg = effectiveConfig(opts);
  const parsed = parseAny(normalizeText(readInput(file), cfg), cfg);
  const report = reviewOps(parsed.ops, cfg);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ report, normalized: parsed.normalized }, null, 2)}\n`);
  } else {
    process.stdout.write(`${reviewText(report)}\n`);
    for (const w of parsed.warnings) process.stdout.write(`  note: ${w}\n`);
  }
  if (!report.ok) process.exitCode = 1;
}

function cmdInit() {
  const cwd = process.cwd();
  const file = join(cwd, 'thaum.json');
  if (existsSync(file)) {
    process.stdout.write(`thaum.json already exists at ${file}\n`);
  } else {
    const scaffold = {
      prefer: 'auto',
      preflightRead: false,
      verify: false,
      root: '.',
      historyFile: '.thaum/history.json',
      scanSecrets: true,
    };
    writeFileSync(file, `${JSON.stringify(scaffold, null, 2)}\n`);
    process.stdout.write(`wrote ${file}\n`);
  }
  const gi = join(cwd, '.gitignore');
  const current = existsSync(gi) ? readFileSync(gi, 'utf8') : '';
  if (!/(^|\n)\.thaum\/(\n|$)/.test(current)) {
    writeFileSync(gi, `${current}${current && !current.endsWith('\n') ? '\n' : ''}.thaum/\n`);
    process.stdout.write(`added .thaum/ to ${gi}\n`);
  }
  process.stdout.write('next: thaum serve, or point opencode at http://127.0.0.1:8787/v1\n');
}

function cmdServe(opts: ParsedArgs): void {
  const host = String(opts.host ?? config.host);
  // A --port is a promise: a collision there is a hard error, not a move. No
  // --port: walk 44088, then 8787, then a random private draw.
  const candidates = portCandidates(opts.port ?? undefined, undefined);
  const explicit = opts.port ? Number(opts.port) : null;
  const server = createAppServer({ ...config, host });
  server.on('error', (err: NodeJS.ErrnoException) => {
    const detail = err.code === 'EADDRINUSE'
      ? `port ${String(explicit ?? opts.port ?? '')} is already in use under ${host}`
      : err.message;
    fail(`server error: ${detail}`);
  });
  void (async (): Promise<void> => {
    const bound = explicit != null ? explicit : await pickFreePort(candidates, host);
    if (bound == null) {
      const list = explicit != null
        ? [String(explicit)]
        : candidates.map((c) => (c ?? 'a random private port')).join(', ');
      fail(`none of the candidate ports ${list} is free under ${host}`);
      return;
    }
    server.listen(bound, host, (): void => {
      recordRunning({ host, port: bound, root: String(config.root || process.cwd()) });
      process.stdout.write(`[symbolic] Thaum ${pkg.version} listening on http://${host}:${bound}/v1\n`);
    });
  })();
  const shutdown = (): void => { server.close(() => process.exit(0)); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.version) {
    process.stdout.write(`${pkg.version}\n`);
    return;
  }
  if (opts.printConfig) {
    const shown = { ...config, ...(config.apiKey ? { apiKey: '***' } : {}) };
    process.stdout.write(`${JSON.stringify({ version: pkg.version, config: shown, models: MODELS }, null, 2)}\n`);
    return;
  }
  if (opts.help) {
    process.stdout.write(`${HELP}\n`);
    return;
  }
  const cmd = opts._[0];
  switch (cmd) {
    case 'serve': return cmdServe(opts);
    case 'apply': return cmdApply(opts);
    case 'reverse': return cmdReverse(opts);
    case 'undo': return cmdUndo(opts);
    case 'recover': return cmdRecover(opts);
    case 'audit': return cmdAudit(opts);
    case 'replay': return cmdReplay(opts);
    case 'stats': return cmdStats(opts);
    case 'learn': return cmdLearn(opts);
    case 'feedback': return cmdFeedback(opts);
    case 'normalize': return cmdNormalize(opts);
    case 'parse': return cmdParse(opts);
    case 'review': return cmdReview(opts);
    case 'init': return cmdInit();
    case undefined: {
      process.stdout.write(`${HELP}\n`);
      return;
    }
    default:
      return fail(`unknown command: ${cmd}\n\n${HELP}`);
  }
}

main();
