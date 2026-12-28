// Runs the gws CLI without a shell, so JSON arguments reach it exactly as written.
//
// gws exit codes: 0 success, 1 API error, 2 sign-in missing, expired or invalid,
// 3 bad arguments, 4 couldn't fetch the API schema, 5 internal error.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// On Windows npm installs gws as .cmd/.ps1 shims, which can't start without a shell, and a shell
// would re-parse the JSON arguments. Run the package's run.js with node instead, or gws.exe when
// gws was installed from a GitHub release.
function findGws() {
  if (process.platform !== 'win32') return ['gws'];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const runJs = path.join(dir, 'node_modules', '@googleworkspace', 'cli', 'run.js');
    if (fs.existsSync(runJs)) return [process.execPath, runJs];
    const exe = path.join(dir, 'gws.exe');
    if (fs.existsSync(exe)) return [exe];
  }
  return null;
}

let cached;
// The command that starts gws, as [executable, ...arguments], or null when it isn't installed.
export const gwsCommand = () => (cached === undefined ? (cached = findGws()) : cached);

function outcome(status, stdout, stderr) {
  const text = (stdout || '').trim();
  let json = null;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    // not JSON; callers fall back to text
  }
  return { status, json, text, stderr: (stderr || '').replace(/^Using keyring backend.*$/gm, '').trim() };
}

const spawnFailure = (error) => (error.code === 'ENOENT' ? { missing: true } : { status: -1, json: null, text: '', stderr: error.message });

// How gws and the libraries inside it word a network failure.
const NETWORK_ERROR = /client error \(|connection error|dns error|tcp connect|tunnel error|error sending request|timed out|failed to lookup|no such host|network is unreachable|connection (was )?(refused|reset|closed)|failed with status 5\d\d/i;

// Whether a call failed because Google couldn't be reached. gws reports a sign-in it couldn't renew
// as an authentication error (exit code 2), even when the reason is that there's no internet.
export function offline(r) {
  return r.status !== 0 && NETWORK_ERROR.test(r.json?.error?.message || r.stderr || r.text || '');
}

// The folder gws keeps its sign-in in, found the way gws finds it.
export function gwsConfigDir() {
  if (process.env.GOOGLE_WORKSPACE_CLI_CONFIG_DIR) return process.env.GOOGLE_WORKSPACE_CLI_CONFIG_DIR;
  const main = path.join(os.homedir(), '.config', 'gws');
  const older = { win32: path.join(process.env.APPDATA || '', 'gws'), darwin: path.join(os.homedir(), 'Library', 'Application Support', 'gws') }[process.platform];
  return !fs.existsSync(main) && older && fs.existsSync(older) ? older : main;
}

// Returns { status, json, text, stderr }, or { missing: true } when gws isn't installed.
export function runGws(args, { cwd } = {}) {
  const command = gwsCommand();
  if (!command) return { missing: true };
  const [cmd, ...pre] = command;
  const r = spawnSync(cmd, [...pre, ...args], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return r.error ? spawnFailure(r.error) : outcome(r.status, r.stdout, r.stderr);
}

// The same without blocking, so several calls can run at once.
export function runGwsAsync(args, { cwd } = {}) {
  const command = gwsCommand();
  if (!command) return Promise.resolve({ missing: true });
  const [cmd, ...pre] = command;
  return new Promise((resolve) => {
    const child = spawn(cmd, [...pre, ...args], { cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
    child.on('error', (error) => resolve(spawnFailure(error)));
    child.on('close', (status) => resolve(outcome(status, stdout, stderr)));
  });
}
