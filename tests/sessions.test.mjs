import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { repository, sandbox } from './helpers.mjs';

const named = (taskNo) => ['--module', 'Shop', '--task', String(taskNo)];
const stop = (box, session) => box.hook('stop-guard.mjs', { session_id: session });

test('another session can continue, deliver and reopen a task', (t) => {
  const box = sandbox(t);
  repository(box);
  box.start('planner', 'Add cart', ['--status', 'To Do']);
  assert.equal(stop(box, 'planner').status, 2);

  assert.match(box.tracker('worker', 'status', [...named(1), '--status', 'In Progress']).note, /no branch yet/);
  assert.match(stop(box, 'worker').message, /#1 "Add cart" \(Shop\)/);
  assert.equal(stop(box, 'planner').status, 0); // taken over
  assert.equal(box.tracker('worker', 'branch').branch, 'task/shop-001-add-cart');
  box.write('cart.js');
  box.tracker('worker', 'pr');
  assert.equal(box.done('worker').ok, true);
  assert.equal(stop(box, 'planner').status, 0); // finished
  assert.equal(box.tracker('planner', 'show').tasks[0].status, 'Complete');

  box.write('cart.js', 'more\n');
  assert.equal(box.tracker('reviewer', 'pr', named(1)).branch, 'task/shop-001-add-cart');
});

test('a task this computer has no record of needs its title for a branch', (t) => {
  const box = sandbox(t);
  repository(box);
  box.start('s1', 'Add cart');
  fs.rmSync(box.at('data/sessions'), { recursive: true });
  assert.match(box.tracker('s2', 'branch', named(1)).error, /--title/);
  box.tracker('s2', 'status', [...named(1), '--status', 'In Progress']);
  assert.match(stop(box, 's2').message, /^#1 \(Shop\) is still/);
  assert.equal(box.tracker('s2', 'branch', [...named(1), '--title', 'Add cart']).branch, 'task/shop-001-add-cart');
});

test('a queued task gets its branch when its turn comes', (t) => {
  const box = sandbox(t);
  repository(box);
  box.start('s1', 'First');
  box.tracker('s1', 'branch');
  box.start('s1', 'Queued', ['--status', 'To Do']);
  box.done('s1');
  assert.match(box.tracker('s1', 'status', ['--status', 'In Progress']).note, /no branch yet/);
  const queued = box.tracker('s1', 'branch');
  assert.equal(queued.branch, 'task/shop-002-queued');
  assert.equal(queued.base, 'main');
});

test('tasks started at the same moment get their own numbers', async (t) => {
  const box = sandbox(t);
  box.start('s0', 'Zero');
  const start = (session) => box.runAsync('tracker.mjs', ['start', '--data', box.at('data'), '--session', session, '--module', 'Shop', '--title', session, '--description', session, '--context', 'c'], { FAKE_GWS_SLOW: '700' });
  const started = await Promise.all(['s1', 's2', 's3'].map(start));
  assert.deepEqual(started.map((s) => s.taskNo).sort(), [2, 3, 4]);
  assert.deepEqual(box.rows().map((r) => r[0]), [1, 2, 3, 4]);
  assert.equal(fs.existsSync(box.at('data/tracker.lock')), false);
});

test('a lock left by a process that has gone is taken over', (t) => {
  const box = sandbox(t);
  fs.writeFileSync(box.at('data/tracker.lock'), '999999999');
  fs.utimesSync(box.at('data/tracker.lock'), new Date(Date.now() - 10000), new Date(Date.now() - 10000));
  assert.equal(box.start('s1', 'Task').ok, true);
});
