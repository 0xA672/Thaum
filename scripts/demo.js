// Offline demo: parse the example diffs and show the tool calls that would be
// sent to the harness, plus a rough token-accounting comparison.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { normalizeText } from '../src/normalize.js';
import { parseAny } from '../src/diff-parser.js';
import { planCalls } from '../src/tool-adapter.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const approx = (s) => Math.ceil(String(s).length / 4);

const TOOLS = [
  { type: 'function', function: { name: 'edit', parameters: { type: 'object', properties: { path: {}, oldString: {}, newString: {}, replaceAll: {} }, required: ['path', 'oldString', 'newString'] } } },
  { type: 'function', function: { name: 'write', parameters: { type: 'object', properties: { path: {}, content: {} }, required: ['path', 'content'] } } },
  { type: 'function', function: { name: 'patch', parameters: { type: 'object', properties: { patchText: {} }, required: ['patchText'] } } },
  { type: 'function', function: { name: 'bash', parameters: { type: 'object', properties: { command: {} }, required: ['command'] } } },
  { type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: {} }, required: ['path'] } } },
];

const files = ['messy-diff.txt', 'begin-patch.txt', 'search-replace.txt'];
let inTotal = 0;
let outTotal = 0;

for (const file of files) {
  const raw = await readFile(path.join(root, 'examples', file), 'utf8');
  const norm = normalizeText(raw);
  const parsed = parseAny(norm, { defaultPath: '' });
  const plan = planCalls(parsed.ops, TOOLS, { prefer: 'auto' });
  const inT = approx(raw) + 400; // pretend a modest harness context
  const outT = approx(JSON.stringify(plan.calls));
  inTotal += inT;
  outTotal += outT;

  console.log(`\n=== ${file} ===`);
  console.log(`format: ${parsed.format}  ops: ${parsed.ops.length}  strategy: ${plan.strategy}`);
  console.log('--- normalized ---');
  console.log(norm.text);
  console.log('--- tool calls ---');
  for (const c of plan.calls) {
    console.log(`${c.name}(${JSON.stringify(c.args).slice(0, 240)})`);
  }
  if (parsed.warnings.length || plan.notes.length) {
    console.log('warnings:', [...parsed.warnings, ...plan.notes].join(' | '));
  }
  console.log(`approx tokens: in ~${inT}, out ~${outT}`);
}

console.log(`\nTotal: in ~${inTotal} tokens, out ~${outTotal} tokens ` +
  `(${Math.round((1 - outTotal / inTotal) * 100)}% fewer output tokens than the incoming context).`);
console.log('No model inference, no file readback, no re-emitted file contents.');
