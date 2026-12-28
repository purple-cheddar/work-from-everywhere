import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { sandbox } from './helpers.mjs';

const RUNS_GWS = [
  'gws drive files list',
  '$x = gws drive about get',
  '& "C:\\Users\\Some One\\AppData\\Roaming\\npm\\gws.cmd" drive about get',
  'C:\\npm\\gws.exe auth status',
  'cmd /c gws drive about get',
  'cmd /c "gws drive about get"',
  'powershell -NoProfile -Command "gws drive list"',
  'Start-Process gws -ArgumentList x',
  'if ($true) { gws auth status }',
  'cd x; gws auth login',
  `$j = '{"a":1}'; gws x --params $j`,
  'Write-Output "hi" | gws x',
];
const MENTIONS_GWS = [
  "Get-Process | Where-Object { $_.Name -match 'node|gws' }",
  "Select-String -Pattern 'foo|gws' README.md",
  'git commit -m "docs: explain setup; gws notes"',
  "git commit -m @'\nfix: x\ngws drive files list\n'@",
  'ls # then; gws x',
  'Get-Command gws',
  'npm install -g @googleworkspace/cli',
  'cd skills\\gws-gmail; ls',
  'Get-Content C:\\x\\gws\\README.md',
];

test('the PowerShell hook blocks running gws, and nothing else', (t) => {
  const box = sandbox(t);
  const status = (command) => box.hook('block-gws-in-powershell.js', { tool_input: { command } }).status;
  for (const command of RUNS_GWS) assert.equal(status(command), 2, command);
  for (const command of MENTIONS_GWS) assert.equal(status(command), 0, command);
  assert.equal(box.hook('block-gws-in-powershell.js', {}).status, 0);
});

test('the Stop hook lets Claude stop while a Google sign-in is waiting', (t) => {
  const box = sandbox(t);
  box.start('s1', 'Task');
  const stop = (event) => box.hook('stop-guard.mjs', { session_id: 's1', ...event }).status;
  assert.equal(stop(), 2);
  assert.equal(stop({ stop_hook_active: true }), 0);
  fs.mkdirSync(box.at('data/signin'), { recursive: true });
  fs.writeFileSync(box.at('data/signin/login.json'), JSON.stringify({ pid: process.pid, startedAt: new Date() }));
  assert.equal(stop(), 0);
  fs.writeFileSync(box.at('data/signin/login.json'), JSON.stringify({ pid: process.pid, startedAt: new Date(Date.now() - 7200000) })); // forgotten
  assert.equal(stop(), 2);
  fs.writeFileSync(box.at('data/signin/login.json'), JSON.stringify({ pid: 999999999, startedAt: new Date() })); // it's gone
  assert.equal(stop(), 2);
});
