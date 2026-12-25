'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const vm = require('node:vm');

const metautil = require('metautil');
const { logText, errorText } = require('../lib/log.js');

const ESC = String.fromCharCode(27);
const LINE = String.fromCharCode(0x2028);
const FORGED = `x\r\n23:00:00  W1  info  Forged${ESC}[2K${LINE}end`;
// Control and format characters, separators of lines and paragraphs
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

test('lib/log - a text of a client stays on one short line', () => {
  const text = logText(FORGED);
  assert.ok(!UNSAFE.test(text), text);
  assert.ok(text.startsWith('x\\u{d}\\u{a}23:00:00'), text);
  assert.strictEqual(logText('/файл a.txt?v=1'), '/файл a.txt?v=1');
  assert.strictEqual(logText('x'.repeat(5000)).length, 1003);
});

test('lib/log - only the frames of an error have lines of their own', () => {
  const inner = vm.runInNewContext('(text) => new RangeError(text)')(FORGED);
  const error = new metautil.Error(`${FORGED}\n    at forged (a.js:1:1)`, {
    code: 400,
    cause: inner,
  });
  const lines = errorText(error).split('\n');
  assert.ok(lines[0].startsWith('Error: x\\u{d}'), lines[0]);
  assert.ok(lines[0].includes('at forged (a.js:1:1)'), lines[0]);
  const isKnown = (line) => /^(Cause: | {4}at )/.test(line);
  assert.ok(lines.slice(1).every(isKnown), lines.join('\n'));
  assert.ok(lines[1].includes(__filename), lines[1]);
  const causes = lines.filter((line) => line.startsWith('Cause: RangeError: '));
  assert.strictEqual(causes.length, 1);
  for (const line of lines) assert.ok(!UNSAFE.test(line), line);
  error.message = 'changed later';
  const changed = errorText(error).split('\n');
  assert.ok(changed[0].startsWith('Error: x\\u{d}'), changed[0]);
  assert.ok(changed[1].startsWith('Cause: '), changed[1]);
});

test('lib/log - any thrown value has a text', () => {
  const broken = new Error('text');
  Object.defineProperty(broken, 'stack', {
    get() {
      throw new Error('No stack');
    },
  });
  const loop = new Error('loop');
  loop.cause = loop;
  assert.strictEqual(errorText('a\nb'), 'a\\u{a}b');
  assert.strictEqual(errorText({ message: 'a\nb' }), 'a\\u{a}b');
  assert.strictEqual(errorText(undefined), 'undefined');
  assert.strictEqual(errorText(null), 'null');
  const bare = Object.assign(new Error('bare'), { stack: '' });
  assert.strictEqual(errorText(bare), 'Error: bare');
  assert.strictEqual(typeof errorText(Object.create(null)), 'string');
  assert.strictEqual(typeof errorText(broken), 'string');
  assert.ok(errorText(loop).split('Cause: ').length < 10);
  const long = Object.assign(new Error('x'), {
    stack: `Error: x${'\n    at a (b.js:1:1)'.repeat(1000)}`,
  });
  assert.ok(errorText(long).split('\n').length < 60);
});
