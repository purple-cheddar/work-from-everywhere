// Small file and process helpers shared by the plugin's scripts.

import fs from 'node:fs';
import path from 'node:path';

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

export function modifiedAt(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

export function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// Waits without giving up the thread, for the scripts that work synchronously.
export const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const LOCK_WAIT = 90000;
const LOCK_STALE = 120000;

// Runs `work` while holding a lock file, so two sessions on this computer take turns. A lock left
// behind by a process that has gone is taken over.
export function withLock(file, work) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT;
  for (;;) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
      break;
    } catch (error) {
      // Windows answers EPERM while another process is deleting the file.
      if (error.code !== 'EEXIST' && error.code !== 'EPERM') throw error;
    }
    if (abandoned(file)) fs.rmSync(file, { force: true });
    else if (Date.now() > deadline) throw new Error('Another session is still adding a task to the sheet. Run this command again in a minute');
    else sleepSync(200);
  }
  try {
    return work();
  } finally {
    fs.rmSync(file, { force: true });
  }
}

function abandoned(file) {
  const age = Date.now() - (modifiedAt(file) ?? Date.now());
  if (age > LOCK_STALE) return true;
  // A lock this new may not have its process ID written yet.
  if (age < 2000) return false;
  try {
    return !alive(Number(fs.readFileSync(file, 'utf8')));
  } catch {
    return false;
  }
}
