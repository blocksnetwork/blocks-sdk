import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { npmDistTag } from './npm-dist-tag.mjs';

const script = fileURLToPath(new URL('./npm-dist-tag.mjs', import.meta.url));

test('a prerelease publishes under next', () => {
  assert.equal(npmDistTag('1.0.29-rc.1'), 'next');
  assert.equal(npmDistTag('1.0.29-rc'), 'next');
});

test('a stable version publishes as latest', () => {
  assert.equal(npmDistTag('1.0.29'), 'latest');
});

test('a malformed version is refused', () => {
  for (const version of ['', '1.0', 'v1.0.29', '1.0.29-', '1.0.29-rc;echo', '1.0.29\n']) {
    assert.throws(() => npmDistTag(version), /Invalid semver/, JSON.stringify(version));
  }
});

test('the command prints the tag the workflow publishes under, and fails on a malformed version', () => {
  assert.equal(execFileSync(process.execPath, [script, '1.0.29-rc.1'], { encoding: 'utf8' }), 'next\n');
  assert.equal(execFileSync(process.execPath, [script, '1.0.29'], { encoding: 'utf8' }), 'latest\n');
  assert.throws(() => execFileSync(process.execPath, [script, 'nope'], { stdio: 'pipe' }));
});

// The publish workflow runs only on a pushed tag, so reading it is the cheapest guard that it uses the tag chosen above.
test('the Node publish workflow chooses its tag with this script and publishes under it', async () => {
  const { readFile } = await import('node:fs/promises');
  const workflow = await readFile(new URL('../.github/workflows/node-npm-publish.yaml', import.meta.url), 'utf8');
  assert.match(workflow, /DIST_TAG="\$\(node scripts\/npm-dist-tag\.mjs "\$VERSION"\)"/);
  assert.match(workflow, /npm publish --access public --tag "\$\{\{ steps\.tag\.outputs\.dist_tag \}\}"/);
});
