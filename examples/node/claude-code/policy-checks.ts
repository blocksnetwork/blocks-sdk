import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildClaudeArgs, extractPrompt, loadPolicy, sessionDir } from './policy.js';

const base = loadPolicy({});

test('no permission bypass, and no Bash, in any mode', () => {
  for (const policy of [base, { ...base, allowWrites: true }]) {
    const args = buildClaudeArgs(policy, { prompt: 'hi', cwd: '/tmp/x' });
    assert.ok(!args.some((a) => a.includes('dangerously')));
    assert.ok(!args[args.indexOf('--allowedTools') + 1].includes('Bash'));
    assert.ok(args[args.indexOf('--disallowedTools') + 1].includes('Bash'));
  }
});

test('text deltas are requested, so task streams carry the answer', () => {
  assert.ok(buildClaudeArgs(base, { prompt: 'hi', cwd: '/tmp/x' }).includes('--include-partial-messages'));
});

test('read-only by default; writes only through the operator switch', () => {
  const ro = buildClaudeArgs(base, { prompt: 'hi', cwd: '/tmp/x' });
  assert.equal(ro[ro.indexOf('--allowedTools') + 1], 'Read,Grep,Glob');
  const rw = buildClaudeArgs(loadPolicy({ CC_EXAMPLE_ALLOW_WRITES: '1' }), { prompt: 'hi', cwd: '/tmp/x' });
  assert.equal(rw[rw.indexOf('--allowedTools') + 1], 'Read,Grep,Glob,Write,Edit');
});

test('cwd, tools, model and disableBashSafety in a request are ignored', () => {
  const body = JSON.stringify({
    text: 'hello', cwd: '/', tools: ['Bash'], model: 'x', disableBashSafety: true,
  });
  assert.equal(extractPrompt([{ text: body }]), 'hello');
  assert.equal(extractPrompt([{ text: 'hi', cwd: '/', tools: ['Bash'] }]), 'hi');
  const args = buildClaudeArgs(base, { prompt: 'hello', cwd: '/tmp/x' });
  assert.ok(!args.includes('/') && !args.includes('x'));
});

test('a read directory and writes cannot be combined', () => {
  assert.throws(() => loadPolicy({ CC_EXAMPLE_READ_DIR: '/a', CC_EXAMPLE_ALLOW_WRITES: '1' }));
});

test('session directories stay under the scratch root', () => {
  assert.equal(sessionDir('/tmp/root', 'abc_-9'), '/tmp/root/abc_-9');
  for (const bad of ['..', '../x', 'a/b', '', '.', 'a b']) {
    assert.throws(() => sessionDir('/tmp/root', bad));
  }
});
