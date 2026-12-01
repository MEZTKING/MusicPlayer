'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SKIP_MESSAGE, symlinkOrSkip } = require('./helpers/symlink-or-skip.js');

function codedError(code) {
  return Object.assign(new Error(code), { code });
}

test('symlink helper skips Windows EPERM with the exact explanation', () => {
  const skips = [];
  const made = symlinkOrSkip(
    { skip(message) { skips.push(message); } },
    'target',
    'link',
    undefined,
    { platform: 'win32', symlink() { throw codedError('EPERM'); } }
  );
  assert.equal(made, false);
  assert.deepEqual(skips, [SKIP_MESSAGE]);
});

test('symlink helper rethrows EPERM outside Windows', () => {
  const error = codedError('EPERM');
  assert.throws(() => symlinkOrSkip(
    { skip() { assert.fail('must not skip'); } },
    'target',
    'link',
    undefined,
    { platform: 'linux', symlink() { throw error; } }
  ), (caught) => caught === error);
});

test('symlink helper rethrows non-EPERM errors on Windows', () => {
  const error = codedError('ENOENT');
  assert.throws(() => symlinkOrSkip(
    { skip() { assert.fail('must not skip'); } },
    'target',
    'link',
    undefined,
    { platform: 'win32', symlink() { throw error; } }
  ), (caught) => caught === error);
});

test('symlink helper returns true without skipping after success', () => {
  const calls = [];
  const made = symlinkOrSkip(
    { skip() { assert.fail('must not skip'); } },
    'target',
    'link',
    'junction',
    { platform: 'win32', symlink(...args) { calls.push(args); } }
  );
  assert.equal(made, true);
  assert.deepEqual(calls, [['target', 'link', 'junction']]);
});
