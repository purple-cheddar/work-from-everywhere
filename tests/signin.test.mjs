import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { test } from 'node:test';
import { SCOPE, sandbox } from './helpers.mjs';

const signin = (box, command, args = [], extra) => box.run('signin.mjs', [command, '--data', box.at('data'), ...args], extra);
const pending = (box) => JSON.parse(fs.readFileSync(box.at('data/signin/login.json'), 'utf8'));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
function begin(box, args) {
  const started = signin(box, 'start', args);
  assert.equal(started.ok, true, started.error);
  const { pid } = pending(box);
  return { ...started, pid, scopes: new URL(started.url).searchParams.get('scope').split(' ').map((s) => s.replace(SCOPE, '')) };
}

test('approved on a phone: the pasted address finishes the sign-in', (t) => {
  const box = sandbox(t, { signedIn: null });
  const { port } = begin(box);
  assert.equal(signin(box, 'finish').code, 'waiting');
  const done = signin(box, 'finish', ['--url', `http://localhost:${port}/?state=x&code=4%2F0AbCdEfGhIjKlMnOpQrStUv`]);
  assert.deepEqual(done, { ok: true, account: 'me@corp.test' });
});

test('a code pasted on its own works as written and as it appears in the address', (t) => {
  for (const code of ['4/0AbCdEfGhIjKlMnOpQrStUv', '4%2F0AbCdEfGhIjKlMnOpQrStUv']) {
    const box = sandbox(t, { signedIn: null });
    begin(box);
    assert.equal(signin(box, 'finish', ['--url', code]).ok, true);
    assert.equal(fs.readFileSync(box.at('state.json.code'), 'utf8'), '4/0AbCdEfGhIjKlMnOpQrStUv');
  }
});

test('approved on this computer: finish needs no address', async (t) => {
  const box = sandbox(t, { signedIn: null });
  const { port } = begin(box);
  await fetch(`http://127.0.0.1:${port}/?code=4/0AbCdEfGhIjKlMnOpQrStUv`);
  assert.equal(signin(box, 'finish').ok, true);
});

test('signed in from a terminal while the link waits: finish notices, and stops the waiting login', (t) => {
  const box = sandbox(t, { signedIn: null });
  const { pid } = begin(box);
  fs.writeFileSync(box.at('config/credentials.enc'), `${SCOPE}drive,${SCOPE}spreadsheets`);
  assert.equal(signin(box, 'finish').ok, true);
  assert.equal(fs.existsSync(box.at('data/signin/login.json')), false);
  assert.equal(alive(pid), false);
});

test("a program that got the old login's process ID is left alone", (t) => {
  const box = sandbox(t, { signedIn: null });
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  t.after(() => other.kill());
  fs.mkdirSync(box.at('data/signin'), { recursive: true });
  fs.writeFileSync(box.at('data/signin/login.json'), JSON.stringify({ pid: other.pid, port: 9, startedAt: '2026-01-01T00:00:00Z' }));
  begin(box);
  assert.equal(alive(other.pid), true);
});

test('finish without a start succeeds when the sign-in works', (t) => {
  assert.equal(signin(sandbox(t), 'finish').ok, true);
  assert.equal(signin(sandbox(t, { signedIn: null }), 'finish').ok, false);
});

test('an earlier sign-in that still works does not pass for the new one', (t) => {
  const box = sandbox(t);
  const { port } = begin(box);
  assert.equal(signin(box, 'finish').code, 'waiting');
  const failed = signin(box, 'finish', ['--url', `http://localhost:${port}/?code=4/0Aused-code-that-fails`]);
  assert.equal(failed.code, 'failed');
  assert.match(failed.error, /complete: error\[auth\]: .*invalid_grant/);
});

test('a refused sign-in is reported, and nothing is left waiting', (t) => {
  const box = sandbox(t, { signedIn: null });
  const { port, pid } = begin(box);
  assert.equal(signin(box, 'finish', ['--url', `http://localhost:${port}/?error=access_denied`]).code, 'denied');
  assert.equal(alive(pid), false);
});

test('signing in again asks for what the last sign-in allowed', (t) => {
  const box = sandbox(t, { signedIn: ['drive', 'spreadsheets', 'gmail.modify', 'calendar'].map((s) => SCOPE + s).join(',') });
  fs.writeFileSync(box.at('data/setup.json'), JSON.stringify({ setupVersion: 2 }));
  assert.equal(box.run('setup.mjs', ['preflight', '--data', box.at('data')]).ok, true);
  fs.rmSync(box.at('config/credentials.enc')); // it expires
  assert.deepEqual(begin(box).scopes, ['drive', 'spreadsheets', 'gmail.modify', 'calendar']);
});

test('the first sign-in asks for Drive and Sheets, and --services adds to them', (t) => {
  assert.deepEqual(begin(sandbox(t, { signedIn: null })).scopes, ['drive', 'spreadsheets']);
  assert.deepEqual(begin(sandbox(t, { signedIn: null }), ['--services', 'gmail,drive']).scopes, ['drive', 'spreadsheets', 'gmail.modify']);
});

test('leaving Sheets out on the consent page is reported', (t) => {
  const box = sandbox(t, { signedIn: null });
  const { port } = begin(box);
  const done = signin(box, 'finish', ['--url', `http://localhost:${port}/?code=4/0AbCdEfGhIjKlMnOpQrStUv&scope=${SCOPE}drive`]);
  assert.equal(done.code, 'access');
  assert.match(done.error, /Sheets/);
});

test('a new sign-in clears the access gws had cached', (t) => {
  const box = sandbox(t);
  fs.writeFileSync(box.at('config/token_cache.json'), 'old');
  const { port } = begin(box);
  assert.equal(signin(box, 'finish').code, 'waiting');
  assert.equal(fs.existsSync(box.at('config/token_cache.json')), true);
  assert.equal(signin(box, 'finish', ['--url', `http://localhost:${port}/?code=4/0AbCdEfGhIjKlMnOpQrStUv`]).ok, true);
  assert.equal(fs.existsSync(box.at('config/token_cache.json')), false);
});

test('no internet is not reported as an expired sign-in', (t) => {
  const box = sandbox(t);
  fs.writeFileSync(box.at('data/setup.json'), JSON.stringify({ setupVersion: 2 }));
  const preflight = (how) => box.run('setup.mjs', ['preflight', '--data', box.at('data')], { FAKE_GWS_FAIL: `drive about get:${how}` });
  assert.equal(preflight('offline').checks[0].id, 'google-connection');
  assert.equal(preflight('expired').checks[0].id, 'google-sign-in');
  assert.equal(box.start('s1', 'Task', [], { FAKE_GWS_FAIL: 'drive files:offline' }).code, 'offline');
  assert.equal(box.start('s1', 'Task', [], { FAKE_GWS_FAIL: 'drive files:expired' }).code, 'auth');
  begin(box);
  fs.writeFileSync(box.at('config/credentials.enc'), `${SCOPE}drive,${SCOPE}spreadsheets `);
  assert.equal(signin(box, 'finish', [], { FAKE_GWS_FAIL: 'drive about get:offline' }).code, 'offline');
});
