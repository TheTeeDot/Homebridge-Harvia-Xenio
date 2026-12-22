import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const notes = (version: string) => spawnSync(process.execPath, ['scripts/release-notes.mjs', version], { encoding: 'utf8' });

test('the changelog has notes for this version', () => {
  const { version, files } = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.equal(notes(version).status, 0, `add ${version} to CHANGELOG.md`);
  assert.ok(files.includes('CHANGELOG.md'), 'the notes ship with the package');
});

test('release notes hold one version only', () => {
  const { stdout } = notes('0.2.0');
  assert.match(stdout, /open means ready/);
  assert.doesNotMatch(stdout, /## 0\.|First version|cabin after a session/);
  assert.equal(notes('9.9.9').status, 1);
  assert.equal(notes('0.2').status, 1);
});
