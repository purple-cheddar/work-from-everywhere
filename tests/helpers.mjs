// A sandbox for one test: its own plugin data folder, a stand-in for gws, and optionally a git
// repository with a bare "origin". Nothing here reaches Google, GitHub or the user's own files.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS = path.join(HERE, '..', 'scripts');
const FAKE = path.join(HERE, 'fake-gws.cjs');
export const SCOPE = 'https://www.googleapis.com/auth/';

export function sandbox(t, { signedIn = `${SCOPE}drive,${SCOPE}spreadsheets` } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wfe-test-')));
  const at = (...p) => path.join(root, ...p);
  for (const dir of ['data', 'config', 'bin/node_modules/@googleworkspace/cli', 'proof']) fs.mkdirSync(at(dir), { recursive: true });
  // Found on Windows as npm's package, and elsewhere as a program named gws.
  fs.writeFileSync(at('bin/node_modules/@googleworkspace/cli/run.js'), `require(${JSON.stringify(FAKE)});\n`);
  fs.writeFileSync(at('bin/gws'), `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(at('proof/log.txt'), 'ok\n');
  if (signedIn) fs.writeFileSync(at('config/credentials.enc'), signedIn);

  const env = { ...process.env, FAKE_GWS_STATE: at('state.json'), GOOGLE_WORKSPACE_CLI_CONFIG_DIR: at('config'), CLAUDE_PLUGIN_DATA: at('data') };
  const pathName = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  env[pathName] = at('bin') + path.delimiter + env[pathName];
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[name];

  const box = { root, at, env, cwd: root };
  const parse = (out) => {
    try {
      return JSON.parse(out);
    } catch {
      throw new Error(`Not JSON: ${out}`);
    }
  };
  // Runs one of the plugin's scripts and returns the JSON it prints.
  box.run = (script, args, extra = {}) => {
    const r = spawnSync(process.execPath, [path.join(SCRIPTS, script), ...args], { cwd: box.cwd, env: { ...env, ...extra }, encoding: 'utf8' });
    return parse(r.stdout || r.stderr);
  };
  box.runAsync = (script, args, extra = {}) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(SCRIPTS, script), ...args], { cwd: box.cwd, env: { ...env, ...extra } });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.on('close', () => {
      try {
        resolve(parse(out));
      } catch (error) {
        reject(error);
      }
    });
  });
  box.tracker = (session, command, args = [], extra) => box.run('tracker.mjs', [command, '--data', at('data'), '--session', session, ...args], extra);
  box.start = (session, title, args = [], extra) => box.tracker(session, 'start', ['--module', 'Shop', '--title', title, '--description', 'd', '--context', 'c', ...args], extra);
  box.done = (session, args = [], extra) => box.tracker(session, 'done', ['--proof-dir', at('proof'), ...args], extra);
  box.hook = (script, event) => {
    const r = spawnSync(process.execPath, [path.join(SCRIPTS, script)], { env, input: JSON.stringify(event), encoding: 'utf8' });
    return { status: r.status, message: r.stderr };
  };
  box.state = () => JSON.parse(fs.readFileSync(at('state.json'), 'utf8'));
  box.setState = (change) => {
    const state = fs.existsSync(at('state.json')) ? box.state() : { files: {}, sheets: {}, shares: [], next: 1 };
    change(state);
    fs.writeFileSync(at('state.json'), JSON.stringify(state));
  };
  box.rows = () => Object.values(box.state().sheets)[0].find((s) => s.title === 'Shop').rows.slice(1);
  box.write = (name, text = 'x\n') => {
    fs.mkdirSync(path.dirname(path.join(box.cwd, name)), { recursive: true });
    fs.writeFileSync(path.join(box.cwd, name), text);
  };
  box.git = (...args) => gitIn(box.cwd, ...args);
  box.commit = (name, message) => {
    box.write(name, `${message}\n`);
    box.git('add', '--all');
    box.git('commit', '-q', '-m', message);
  };
  t.after(async () => {
    // A sign-in still waiting for approval would keep the folder in use.
    try {
      process.kill(JSON.parse(fs.readFileSync(at('data/signin/login.json'), 'utf8')).pid);
    } catch {
      // none is waiting
    }
    // Windows takes a moment to let go of a folder that a stopped process was using.
    for (let tries = 25; ; tries--) {
      try {
        return fs.rmSync(root, { recursive: true, force: true });
      } catch (error) {
        if (!tries) throw error;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
  });
  return box;
}

function gitIn(cwd, ...args) {
  const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false'];
  const r = spawnSync('git', [...identity, ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

// A repository on main, pushed to a bare "origin". The box's commands then run in it.
export function repository(box) {
  gitIn(box.root, 'init', '-q', '--bare', '-b', 'main', box.at('origin.git'));
  gitIn(box.root, 'init', '-q', '-b', 'main', box.at('repo'));
  box.cwd = box.at('repo');
  for (const [name, value] of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['core.autocrlf', 'false'], ['commit.gpgsign', 'false']]) box.git('config', name, value);
  box.commit('README.md', 'first');
  box.git('remote', 'add', 'origin', box.at('origin.git'));
  box.git('push', '-q', '-u', 'origin', 'main');
  box.git('remote', 'set-head', 'origin', 'main');
}
