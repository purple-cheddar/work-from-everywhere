#!/usr/bin/env node
// Google sign-in for gws that works from a phone.
//
//   node signin.mjs start  --data <plugin data dir> [--services drive,sheets]
//       Starts `gws auth login` in the background and prints the sign-in link. gws waits for
//       Google to send the browser back to http://localhost:<port> on this computer. The link asks
//       for what the last sign-in allowed, so signing in again doesn't take access away; without
//       one, for Drive and Sheets. --services asks for the named services instead.
//   node signin.mjs finish --data <plugin data dir> [--url <address>]
//       Completes the sign-in. Approved in a browser on this computer, the sign-in finishes by
//       itself and --url isn't needed. Approved on a phone, the phone can't reach this computer's
//       localhost, so its page fails to load: --url takes the address that page shows (or just its
//       code), and this script delivers it to the waiting gws. A sign-in made another way, such as
//       `gws auth login` in a terminal, counts too.
//
// Prints one JSON object. Exits 0 on success, 1 on failure. On failure, "code" is "waiting" (not
// approved yet), "denied", "offline", "access" (Drive or Sheets isn't allowed) or "failed".

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { parseArgs } from './lib/args.mjs';
import { alive, readJson, writeJson } from './lib/files.mjs';
import { googleAccess, rememberAccess, rememberedAccess, shortScope, signInStamp } from './lib/google.mjs';
import { gwsCommand, gwsConfigDir } from './lib/gws.mjs';

const DEFAULT_SERVICES = ['drive', 'sheets'];
const URL_WAIT = 15000; // for gws to print the sign-in link
const FINISH_WAIT = 30000; // for gws to save the sign-in once it has the code
const LOCAL_WAIT = 3000; // the same when the browser on this computer already delivered it

const stateFile = (ctx) => path.join(ctx.data, 'signin', 'login.json');
const logFile = (ctx) => path.join(ctx.data, 'signin', 'login.log');

async function start(ctx, opts) {
  const command = gwsCommand();
  if (!command) throw new Error('gws is not installed. Run the task-setup skill.');
  await stopEarlier(ctx);
  // Known now, so finish can tell a new sign-in from one that already worked.
  const hadAccess = googleAccess().ok;
  if (hadAccess) rememberAccess(ctx.data);
  const scopes = opts.services ? null : rememberedAccess(ctx.data);
  const services = [...new Set([...DEFAULT_SERVICES, ...(opts.services || '').split(',').map((s) => s.trim()).filter(Boolean)])];
  const access = scopes ? ['--scopes', scopes.join(',')] : ['-s', services.join(',')];

  fs.mkdirSync(path.dirname(logFile(ctx)), { recursive: true });
  const log = fs.openSync(logFile(ctx), 'w');
  const [cmd, ...pre] = command;
  // Detached, so the login keeps waiting after this script and Claude's command end.
  const child = spawn(cmd, [...pre, 'auth', 'login', ...access], { detached: true, stdio: ['ignore', log, log], windowsHide: true });
  child.unref();
  fs.closeSync(log);

  const deadline = Date.now() + URL_WAIT;
  let url;
  while (!url && Date.now() < deadline) {
    await sleep(300);
    url = (readLog(ctx).match(/https:\/\/accounts\.google\.com\/\S+/) || [])[0];
    if (!url && !alive(child.pid)) break;
  }
  if (!url) {
    stop(child.pid);
    throw new Error(`gws didn't print a sign-in link: ${tail(ctx) || 'no output'}`);
  }
  const port = Number(new URL(new URL(url).searchParams.get('redirect_uri') || 'http://localhost').port);
  writeJson(stateFile(ctx), { pid: child.pid, port, startedAt: new Date().toISOString(), hadAccess, stamp: signInStamp() });
  return { ok: true, url, port, access: scopes ? scopes.map(shortScope) : services };
}

async function finish(ctx, opts) {
  const state = readJson(stateFile(ctx));
  if (!state) {
    const google = googleAccess();
    if (google.ok) return signedIn(ctx, google);
    throw new Error('No sign-in was started. Run the start command first.');
  }
  const pasted = (opts.url || '').trim();

  if (pasted && alive(state.pid)) {
    const query = callbackQuery(pasted, state.port);
    if (query.error) {
      await stopEarlier(ctx);
      return { ok: false, code: 'denied', error: `Google didn't grant access: ${query.error}. Start the sign-in again.` };
    }
    await deliver(state.port, query.search);
  }
  const deadline = Date.now() + (pasted ? FINISH_WAIT : LOCAL_WAIT);
  while (alive(state.pid) && Date.now() < deadline) await sleep(300);

  // The waiting gws saved a sign-in, or someone signed in another way, such as in a terminal.
  const renewed = signInStamp() !== state.stamp || /"status":\s*"success"/.test(readLog(ctx));
  // gws keeps using the access it had before a new sign-in until that runs out, up to an hour later
  // (googleworkspace/cli issue 984). Without its cache it asks Google for new access right away.
  if (renewed) fs.rmSync(path.join(gwsConfigDir(), 'token_cache.json'), { force: true });

  if (renewed || !state.hadAccess) {
    const google = googleAccess();
    if (google.ok) {
      await stopEarlier(ctx);
      return signedIn(ctx, google);
    }
    if (google.id === 'google-connection') return { ok: false, code: 'offline', error: `${google.detail}. Check the internet connection, then run this command again.` };
    if (renewed && google.id !== 'google-sign-in') {
      await stopEarlier(ctx);
      return { ok: false, code: 'access', error: `Signed in, but ${google.detail}. ${google.fix}` };
    }
  }
  if (alive(state.pid)) {
    return {
      ok: false,
      code: 'waiting',
      error: pasted
        ? `gws is still waiting after the code was delivered: ${tail(ctx) || 'no output'}`
        : 'Google access isn\'t working yet, so the sign-in isn\'t finished. Approve it in the browser; on a phone, paste the address of the page that failed to load. '
          + 'If you pressed Cancel or closed the page, ask for a new link.',
    };
  }
  const reason = tail(ctx);
  await stopEarlier(ctx);
  return { ok: false, code: 'failed', error: `The sign-in didn't complete: ${reason || 'gws stopped without saying why'}. Start it again.` };
}

function signedIn(ctx, google) {
  rememberAccess(ctx.data);
  return { ok: true, account: google.detail };
}

// Turns what the user pasted (the full address, the address without http://, or just the code) into
// the query string gws expects on its localhost callback.
function callbackQuery(pasted, port) {
  let text = pasted.replace(/^["'<\s]+|["'>\s]+$/g, '');
  if (/^(localhost|127\.0\.0\.1)[:/]/i.test(text)) text = `http://${text}`;
  if (/^https?:\/\//i.test(text)) {
    const url = new URL(text);
    if (!/^(localhost|127\.0\.0\.1)$/i.test(url.hostname)) throw new Error(`That address isn't the localhost page Google sends the browser back to: ${url.hostname}`);
    if (url.port && Number(url.port) !== port) throw new Error('That address belongs to an earlier sign-in. Use the newest sign-in link, or start again.');
    if (url.searchParams.get('error')) return { error: url.searchParams.get('error') };
    if (!url.searchParams.get('code')) throw new Error('That address has no sign-in code. Copy the whole address from the address bar.');
    return { search: url.search };
  }
  if (/^\??code=/.test(text) || text.includes('&code=')) return { search: `?${text.replace(/^\?/, '')}` };
  // A code on its own, as written (4/0A…) or as it appears in the address (4%2F0A…).
  if (/^(?:[\w./-]|%[0-9a-f]{2}){20,}$/i.test(text)) return { search: `?code=${encodeURIComponent(decodeURIComponent(text))}` };
  throw new Error('That doesn\'t look like the sign-in address or code. Copy the whole address from the address bar of the page that failed to load.');
}

// gws listens on localhost; depending on the system that's IPv4 or IPv6.
async function deliver(port, search) {
  let lastError;
  for (const host of ['127.0.0.1', '[::1]']) {
    try {
      await fetch(`http://${host}:${port}/${search}`, { signal: AbortSignal.timeout(10000) });
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`Couldn't reach the waiting sign-in on port ${port}: ${lastError?.cause?.message || lastError?.message}. Start the sign-in again.`);
}

// Ends the login that is waiting, if there is one. A login that ended long ago can leave its process
// ID to another program, so it's only stopped while its port still answers.
async function stopEarlier(ctx) {
  const state = readJson(stateFile(ctx));
  if (state && alive(state.pid) && await listening(state.port)) stop(state.pid);
  fs.rmSync(stateFile(ctx), { force: true });
}

async function listening(port) {
  for (const host of ['127.0.0.1', '::1']) {
    const open = await new Promise((resolve) => {
      const socket = net.connect({ host, port, timeout: 1000 });
      const end = (result) => {
        socket.destroy();
        resolve(result);
      };
      socket.on('connect', () => end(true)).on('error', () => end(false)).on('timeout', () => end(false));
    });
    if (open) return true;
  }
  return false;
}

// Stops the login and anything it started (the npm launcher runs the real gws as a child).
function stop(pid) {
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-pid);
  } catch {
    // already gone
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readLog(ctx) {
  try {
    return fs.readFileSync(logFile(ctx), 'utf8');
  } catch {
    return '';
  }
}

// The error gws printed, or else the end of its output without its opening lines and the link.
const tail = (ctx) => (readLog(ctx).match(/^error\[.*$/m) || [])[0]?.slice(0, 500) || readLog(ctx).replace(/^(Using keyring backend|Open this URL|\s*https:\/\/accounts\.google\.com\/).*$/gm, '').trim().split('\n').slice(-3).join(' ').slice(0, 500);

const commands = { start, finish };
try {
  const { command, opts } = parseArgs(process.argv.slice(2));
  if (!commands[command]) throw new Error(`Unknown command "${command}". Use one of: ${Object.keys(commands).join(', ')}`);
  const data = opts.data || process.env.CLAUDE_PLUGIN_DATA;
  if (!data) throw new Error('Pass --data with the plugin data folder');
  const result = await commands[command]({ data }, opts);
  console.log(JSON.stringify(result, null, 2));
  if (result.ok === false) process.exitCode = 1;
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: error.message }, null, 2));
  process.exitCode = 1;
}
