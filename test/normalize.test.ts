import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeText, isDiffLike } from '../src/normalize.js';

test('cleans CRLF, fences, quote gutters, indentation and header trailing spaces', () => {
  const messy = [
    'Here is the patch:',
    '```diff',
    '  > --- a/src/app.js   ',
    '  > +++ b/src/app.js',
    '  > @@ -1,3 +1,3 @@',
    '  >  const a = 1;',
    '  > -const b = 2;  ',
    '  > +const b = 3;',
    '```',
    '',
  ].join('\r\n');

  const { lines, hadFences } = normalizeText(messy);
  assert.equal(hadFences, true);
  assert.ok(lines.includes('--- a/src/app.js'));
  assert.ok(lines.includes('+++ b/src/app.js'));
  assert.ok(lines.includes('@@ -1,3 +1,3 @@'));
  assert.ok(lines.includes(' const a = 1;'));
  assert.ok(lines.includes('-const b = 2;'));
  assert.ok(lines.includes('+const b = 3;'));
  assert.ok(isDiffLike({ text: lines.join('\n'), lines }));
});

test('preserves leading indentation inside content lines', () => {
  const { lines } = normalizeText([
    '*** Begin Patch',
    '*** Update File: x.js',
    '@@',
    '-    let a = 1;',
    '+    let a = 2;',
    '*** End Patch',
  ].join('\n'));
  assert.ok(lines.includes('-    let a = 1;'));
  assert.ok(lines.includes('+    let a = 2;'));
});

test('keepTrailingWs preserves byte-exact diff bodies', () => {
  const { lines } = normalizeText('-let a = 1;   \n+let a = 1;   ', { keepTrailingWs: true });
  assert.ok(lines.includes('-let a = 1;   '));
  assert.ok(lines.includes('+let a = 1;   '));
});

test('does not strip quote gutters from ordinary prose', () => {
  const { lines } = normalizeText('> just a note\n> another note');
  assert.equal(lines[0], '> just a note');
});

test('strips a trailing harness message reference (@N@)', () => {
  assert.equal(normalizeText('hi\n\n@1@').text, 'hi');
  assert.equal(normalizeText('hi\n\n@123@\n').text, 'hi');
  assert.equal(normalizeText('ping\r\n\r\n@7@').text, 'ping');
  // Only a reference on the final line is dropped.
  assert.equal(normalizeText('hi\n\n@1@\nmore').text, 'hi\n\n@1@\nmore');
  assert.equal(normalizeText('@1@').text, '');
  // Idempotent.
  const once = normalizeText('hi\n\n@1@').text;
  assert.equal(normalizeText(once).text, once);
});
