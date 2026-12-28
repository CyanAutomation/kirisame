import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

test('merge-base resolver returns one full SHA and rejects invalid or ambiguous comparisons', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fallow-merge-base-'));
  const resolver = fileURLToPath(new URL('./resolve-fallow-merge-base.sh', import.meta.url));
  const git = (...args) => execFileSync('git', args, {
    cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const commit = (file, value, message) => {
    writeFileSync(join(dir, file), value);
    git('add', file);
    git('commit', '-m', message);
    return git('rev-parse', 'HEAD');
  };

  try {
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.test');
    git('config', 'user.name', 'Fallow merge-base fixture');
    const base = commit('base.txt', 'base\n', 'base');
    git('checkout', '-b', 'left');
    const left = commit('left.txt', 'left\n', 'left');
    git('checkout', '-b', 'right', base);
    const right = commit('right.txt', 'right\n', 'right');

    git('checkout', 'left');
    git('merge', '--no-ff', 'right', '-m', 'left merge');
    const leftMerge = git('rev-parse', 'HEAD');
    git('checkout', 'right');
    git('merge', '--no-ff', left, '-m', 'right merge');
    const rightMerge = git('rev-parse', 'HEAD');
    git('checkout', '--detach', leftMerge);

    const ambiguous = git('merge-base', '--all', 'HEAD', rightMerge).split('\n');
    assert.equal(ambiguous.length, 2);
    assert.ok(ambiguous.includes(left));
    assert.ok(ambiguous.includes(right));
    const rejected = spawnSync('bash', [resolver, rightMerge], { cwd: dir, encoding: 'utf8' });
    assert.equal(rejected.status, 2, rejected.stderr);
    assert.equal(rejected.stdout, '');
    assert.match(rejected.stderr, /exactly one unique merge base; found 2 best merge bases/);

    const unique = spawnSync('bash', [resolver, base], { cwd: dir, encoding: 'utf8' });
    assert.equal(unique.status, 0, unique.stderr);
    assert.equal(unique.stdout.trim(), base);

    const invalid = spawnSync('bash', [resolver, 'not-a-full-sha'], { cwd: dir, encoding: 'utf8' });
    assert.equal(invalid.status, 2);
    assert.match(invalid.stderr, /full 40-character PR base SHA/);

    const missing = spawnSync('bash', [resolver, '0'.repeat(40)], { cwd: dir, encoding: 'utf8' });
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /could not resolve the PR base SHA to a commit/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
