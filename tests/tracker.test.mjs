import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { repository, sandbox } from './helpers.mjs';

const stop = (box, session) => box.hook('stop-guard.mjs', { session_id: session });

test('a task goes from start to done', (t) => {
  const box = sandbox(t);
  repository(box);
  assert.equal(box.start('s1', 'Add cart').taskNo, 1);
  assert.deepEqual(box.tracker('s1', 'branch').branch, 'task/shop-001-add-cart');
  box.write('cart.js');
  assert.equal(stop(box, 's1').status, 2);
  assert.equal(box.tracker('s1', 'pr', ['--message', 'Add cart']).pushed, true);
  const done = box.done('s1', ['--remark', 'Works']);
  assert.equal(done.status, 'Complete');
  assert.equal(done.sharing, 'anyone');
  assert.match(box.rows()[0][8], /Complete: Works/);
  assert.equal(stop(box, 's1').status, 0);
});

test('a remark can start with two dashes', (t) => {
  const box = sandbox(t);
  box.start('s1', 'Task');
  assert.equal(box.tracker('s1', 'status', ['--status', 'Blocked', '--remark', '--force was rejected']).ok, true);
  assert.match(box.rows()[0][8], /Blocked: --force was rejected/);
  assert.match(box.tracker('s1', 'status', ['--status', 'Blocked', '--remark']).error, /--remark needs a value/);
});

test('a temporary Drive error never makes a second Agent Tasks folder', (t) => {
  const box = sandbox(t);
  box.start('s1', 'Task');
  const before = fs.readFileSync(box.at('data/drive.json'), 'utf8');
  box.setState((s) => {
    Object.values(s.files).find((f) => f.name === 'Agent Tasks').name = 'Renamed';
  });
  assert.equal(box.start('s1', 'Next', [], { FAKE_GWS_FAIL: 'drive files get:once' }).ok, true);
  assert.equal(box.start('s1', 'Offline', [], { FAKE_GWS_FAIL: 'drive files get:offline' }).code, 'offline');
  assert.equal(fs.readFileSync(box.at('data/drive.json'), 'utf8'), before);
  assert.equal(Object.values(box.state().files).filter((f) => f.mimeType.endsWith('folder')).length, 1);
});

test('only a refusal by the admin shares the proof with the company instead of everyone', (t) => {
  const box = sandbox(t);
  box.start('s1', 'One');
  assert.equal(box.done('s1', [], { FAKE_GWS_FAIL: 'drive permissions create:once' }).sharing, 'anyone');
  box.start('s1', 'Two');
  assert.equal(box.done('s1', [], { FAKE_GWS_FAIL: 'drive permissions create:blocked' }).sharing, 'domain');
  box.start('s1', 'Three');
  assert.equal(box.done('s1', [], { FAKE_GWS_FAIL: 'drive permissions create:offline' }).code, 'offline');
});

test('cleanup lists old delivered proof, and deletes it only when told to', (t) => {
  const box = sandbox(t);
  const proof = (n) => box.at(`data/proof/Shop/${n}`);
  for (const n of [1, 2, 3]) {
    fs.mkdirSync(`${proof(n)}/Logs`, { recursive: true });
    fs.writeFileSync(`${proof(n)}/Logs/a.txt`, 'x'.repeat(200000));
    box.start('s1', `Task ${n}`);
    if (n < 3) box.done('s1');
  }
  fs.utimesSync(`${proof(2)}/Logs/a.txt`, new Date(), new Date(Date.now() + 60000)); // retaken after delivery
  const cleanup = (...args) => box.tracker('s1', 'cleanup', args);
  assert.deepEqual(cleanup().tasks, []); // delivered today
  const listed = cleanup('--days', '0');
  assert.deepEqual(listed.tasks.map((x) => x.taskNo), [1]);
  assert.equal(listed.totalMegabytes, 0.2);
  assert.equal(fs.existsSync(proof(1)), true);
  assert.equal(cleanup('--days', '0', '--delete').deleted, true);
  assert.deepEqual([1, 2, 3].map((n) => fs.existsSync(proof(n))), [false, true, true]);
});
