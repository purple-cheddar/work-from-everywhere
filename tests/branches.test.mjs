import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { repository, sandbox } from './helpers.mjs';

test('the next task in the same checkout gets its own branch from main', (t) => {
  const box = sandbox(t);
  repository(box);
  box.start('s1', 'First');
  box.tracker('s1', 'branch');
  box.write('first.js');
  box.tracker('s1', 'pr');
  box.done('s1');
  box.start('s1', 'Second');
  const second = box.tracker('s1', 'branch');
  assert.equal(second.base, 'main');
  assert.match(second.note, /task\/shop-001-first/);
  assert.equal(fs.existsSync(box.at('repo/first.js')), false);
  assert.equal(box.git('log', '--oneline', 'origin/main..HEAD'), '');
});

test('--stack builds on the earlier task on purpose', (t) => {
  const box = sandbox(t);
  repository(box);
  box.start('s1', 'First');
  box.tracker('s1', 'branch');
  box.write('first.js');
  box.tracker('s1', 'pr');
  box.done('s1');
  box.start('s1', 'Second');
  assert.equal(box.tracker('s1', 'branch', ['--stack']).base, 'task/shop-001-first');
  assert.equal(fs.existsSync(box.at('repo/first.js')), true);
});

test('unpushed commits are never carried along without asking', (t) => {
  for (const [option, carried] of [['--from-base', false], ['--include-commits', true]]) {
    const box = sandbox(t);
    repository(box);
    box.commit('wip.js', 'my unpushed work');
    box.start('s1', 'Tiny fix');
    const asked = box.tracker('s1', 'branch');
    assert.equal(asked.code, 'unpushed');
    assert.match(asked.commits[0], /my unpushed work/);
    assert.equal(box.git('branch', '--show-current'), 'main');
    assert.equal(box.tracker('s1', 'branch', [option]).base, 'main');
    assert.equal(fs.existsSync(box.at('repo/wip.js')), carried);
  }
});

test('a task without changes is skipped, also when local main is behind GitHub', (t) => {
  const box = sandbox(t);
  repository(box);
  box.git('switch', '-q', '-c', 'teammate');
  box.commit('new.js', 'merged by a teammate');
  box.git('push', '-q', 'origin', 'teammate:main');
  box.git('switch', '-q', '-c', 'claude/worktree', 'origin/main');
  box.start('s1', 'Audit only');
  assert.equal(box.tracker('s1', 'branch').base, 'main');
  assert.match(box.tracker('s1', 'pr').skipped, /no commits beyond main/);
});

test("the plugin's own config file doesn't count as an uncommitted change", (t) => {
  const box = sandbox(t);
  repository(box);
  box.write('.claude/work-from-everywhere.json', '{"module":"Shop"}');
  box.start('s1', 'First task here');
  assert.equal(box.tracker('s1', 'branch').ok, true);

  box.start('s2', 'Another');
  box.write('mine.js');
  const dirty = box.tracker('s2', 'branch');
  assert.equal(dirty.code, 'dirty');
  assert.deepEqual(dirty.files, ['?? mine.js']);
});

test('new files that look like secrets are not committed without asking', (t) => {
  const box = sandbox(t);
  repository(box);
  box.start('s1', 'Fix');
  box.tracker('s1', 'branch');
  for (const file of ['.env', 'config/.env.local', 'server.pem', '.env.example', 'keys.js']) box.write(file);
  box.git('add', '.env');
  const asked = box.tracker('s1', 'pr');
  assert.equal(asked.code, 'secrets');
  assert.deepEqual(asked.files.sort(), ['.env', 'config/.env.local', 'server.pem']);
  assert.equal(box.git('log', '--oneline', 'main..HEAD'), '');
  box.git('rm', '-q', '--cached', '.env');
  box.write('.gitignore', '.env\n.env.local\n*.pem\n');
  assert.equal(box.tracker('s1', 'pr').pushed, true);
  assert.equal(box.git('ls-files', '.env', 'server.pem'), '');
});

test('without a remote, the work is committed and stays on this computer', (t) => {
  const box = sandbox(t);
  repository(box);
  box.git('remote', 'remove', 'origin');
  box.start('s1', 'Local only');
  assert.equal(box.tracker('s1', 'branch').base, 'main');
  box.write('local.js');
  const result = box.tracker('s1', 'pr');
  assert.match(result.skipped, /no "origin" remote/);
  assert.match(box.git('log', '--oneline', 'main..HEAD'), new RegExp(result.committed));
});

test('names without Latin letters get different branches', (t) => {
  const box = sandbox(t);
  repository(box);
  box.start('s1', '修复购物车');
  assert.equal(box.tracker('s1', 'branch').branch, 'task/shop-001-修复购物车');
});
