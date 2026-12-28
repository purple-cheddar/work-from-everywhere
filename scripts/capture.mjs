#!/usr/bin/env node
// Proof capture for the /work-from-everywhere workflow, using Playwright.
//
//   node capture.mjs check   --data <plugin data dir>
//   node capture.mjs install --data <plugin data dir> [--browsers] [--mp4]
//   node capture.mjs shots   --data <plugin data dir> (--spec-json '<json>' | --spec <file>)
//   node capture.mjs text    --data <plugin data dir> --in <log.txt> --out <image.png> [--title <title>]
//
// Playwright is installed in the plugin's data folder, pinned to the version whose browsers are
// already in the local Playwright cache, so no browser download is needed.
//
// Playwright records WebM, which iPhones often won't play, and its own ffmpeg can only write WebM.
// --mp4 installs the ffmpeg-static package (an ffmpeg build with H.264) into the data folder, and
// each video is then converted to MP4.
//
// A "shots" spec:
//   {
//     "out": "<proof folder>",
//     "baseUrl": "http://localhost:3000",                        may end in a path the app runs under, such as /app
//     "login": [ steps ],                                        optional, runs before every capture
//     "pages": [ { "name": "Cart", "path": "/cart", "steps": [ steps ], "expectStatus": 404 } ],
//     "video": { "name": "Apply a coupon", "path": "/cart" | "steps": [ steps ], "mobileSteps": [ steps ] },  optional
//     "devices": [ "iPhone SE", ... ]                            optional, replaces the defaults
//   }
// A step is an object with one key: goto, click, fill [selector, value], press [selector, key] or a
// key, hover, select [selector, value], check, waitFor, wait (ms), scroll (pixels), tour.
//
// A page that answers with an HTTP error (400 or higher) is captured and reported as an error, unless
// "expectStatus" says the error page is what the task is about.
//
// The video is recorded twice, on a desktop and on a phone. A "tour" step scrolls smoothly from the
// top of the page to the bottom and back, so the whole page is seen; put one on each page the task
// is about, and none on pages the video only passes through. "path" alone is short for going to that
// page and touring it. "mobileSteps" replace "steps" on the phone, for example to open a menu first.

import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from './lib/args.mjs';

const PLAYWRIGHT = 'playwright-core@1.62.1';
const FFMPEG = 'ffmpeg-static@5.3.0';

// Mainstream sizes, smallest first. Named presets come from Playwright's device list and carry the
// real viewport, pixel ratio, user agent and engine (WebKit for Apple devices).
const DEFAULT_DEVICES = [
  'iPhone SE (3rd gen)',
  'iPhone 15 Pro',
  'Pixel 7',
  'iPad Mini',
  'iPad Pro 11',
  { name: 'Laptop', viewport: { width: 1366, height: 768 } },
  { name: 'Desktop', viewport: { width: 1920, height: 1080 } },
];
const VIDEOS = [
  { name: 'Desktop', viewport: { width: 1280, height: 720 } },
  // Chromium, like the desktop video, because setup checks video recording in Chromium.
  { name: 'Mobile', device: 'Pixel 7' },
];
const TOUR_SPEED = 700; // pixels a second; longer pages scroll faster so a tour stays under TOUR_MAX
const TOUR_MAX = 20000;
const MAX_LOG_LINES = 400;

function playwright(data) {
  try {
    return createRequire(path.join(data, 'index.js'))('playwright-core');
  } catch {
    throw new Error(`Playwright isn't installed in ${data}. Run the task-setup skill.`);
  }
}

function check(ctx) {
  let pw;
  try {
    pw = playwright(ctx.data);
  } catch {
    return { ok: true, ready: false, playwright: null };
  }
  const { version } = JSON.parse(fs.readFileSync(path.join(ctx.data, 'node_modules', 'playwright-core', 'package.json'), 'utf8'));
  const browsers = { chromium: fs.existsSync(pw.chromium.executablePath()), webkit: fs.existsSync(pw.webkit.executablePath()) };
  return { ok: true, ready: browsers.chromium && browsers.webkit, playwright: version, browsers, mp4: !!mp4Encoder(ctx.data) };
}

function install(ctx, opts) {
  fs.mkdirSync(ctx.data, { recursive: true });
  const packages = opts.mp4 ? `${PLAYWRIGHT} ${FFMPEG}` : PLAYWRIGHT;
  // npm is a .cmd shim on Windows, so it needs a shell; every argument here is fixed or quoted.
  const npm = spawnSync(`npm install --prefix "${ctx.data}" ${packages} --no-audit --no-fund --loglevel=error`, { shell: true, encoding: 'utf8' });
  if (npm.status !== 0) throw new Error(`npm install failed: ${(npm.stderr || npm.stdout).trim().slice(-800)}`);
  if (opts.browsers) {
    const cli = path.join(ctx.data, 'node_modules', 'playwright-core', 'cli.js');
    const r = spawnSync(process.execPath, [cli, 'install', 'chromium', 'webkit', 'ffmpeg'], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`Browser download failed: ${(r.stderr || r.stdout).trim().slice(-800)}`);
  }
  // ffmpeg-static downloads its binary in an install script, which newer npm versions skip.
  if (opts.mp4 && !mp4Encoder(ctx.data)) {
    const r = spawnSync(process.execPath, ['install.js'], { cwd: path.join(ctx.data, 'node_modules', 'ffmpeg-static'), encoding: 'utf8' });
    if (r.status !== 0 || !mp4Encoder(ctx.data)) throw new Error(`The MP4 encoder download failed: ${(r.stderr || r.stdout || '').trim().slice(-800)}`);
  }
  return check(ctx);
}

// The path of the ffmpeg build that can write MP4, or null when it isn't installed.
function mp4Encoder(data) {
  try {
    const file = createRequire(path.join(data, 'index.js'))('ffmpeg-static');
    return file && fs.existsSync(file) ? file : null;
  } catch {
    return null;
  }
}

// Converts a WebM recording to an MP4 (H.264) that phones play, with the moov atom first so it
// starts playing before it has fully downloaded. H.264 needs even dimensions, hence the scale.
function toMp4(ffmpeg, input, output) {
  const r = spawnSync(ffmpeg, [
    '-y', '-loglevel', 'error', '-i', input,
    '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
    '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an', output,
  ], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error((r.stderr || r.error?.message || `exit code ${r.status}`).trim().split('\n').pop());
}

async function shots(ctx, opts) {
  const spec = opts['spec-json']
    ? JSON.parse(opts['spec-json'])
    : JSON.parse(fs.readFileSync(required(opts, 'spec'), 'utf8'));
  if (!spec.out) throw new Error('The spec needs "out", the proof folder');
  if (!spec.pages?.length && !spec.video) throw new Error('The spec needs "pages", "video" or both');
  if (spec.video && !spec.video.steps?.length && !spec.video.path) throw new Error('The video needs "steps" or the "path" of the page the task is about');
  const out = path.resolve(spec.out);
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, '_spec.json'), JSON.stringify(spec, null, 2));

  const pw = playwright(ctx.data);
  const devices = (spec.devices || DEFAULT_DEVICES).map((d, i) => device(pw, d, i));
  const result = { ok: true, out, screenshots: [], videos: [], errors: [], warnings: [] };

  if (spec.pages?.length) {
    const dir = path.join(out, 'Screenshots');
    fs.mkdirSync(dir, { recursive: true });
    for (const engine of new Set(devices.map((d) => d.engine))) {
      const browser = await pw[engine].launch();
      try {
        for (const d of devices.filter((x) => x.engine === engine)) {
          const context = await browser.newContext(d.options);
          context.setDefaultTimeout(15000);
          const page = await context.newPage();
          try {
            await run(page, spec.login, spec.baseUrl);
            for (const p of spec.pages) {
              const file = path.join(dir, `${safe(p.name)} - ${String(d.index + 1).padStart(2, '0')} ${d.name}.png`);
              try {
                const failed = await run(page, [{ goto: p.path ?? p.url }, ...(p.steps || [])], spec.baseUrl, p.expectStatus);
                await settle(page);
                await page.screenshot({ path: file, fullPage: p.fullPage !== false });
                result.screenshots.push(path.relative(out, file));
                result.errors.push(...failed.map((f) => `${p.name} on ${d.name}: ${f}`));
              } catch (e) {
                result.errors.push(`${p.name} on ${d.name}: ${firstLine(e)}`);
              }
            }
          } catch (e) {
            result.errors.push(`Login on ${d.name}: ${firstLine(e)}`);
          } finally {
            await context.close();
          }
        }
      } finally {
        await browser.close();
      }
    }
  }

  if (spec.video) {
    const dir = path.join(out, 'Video');
    fs.mkdirSync(dir, { recursive: true });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wfe-video-'));
    const ffmpeg = mp4Encoder(ctx.data);
    if (!ffmpeg) result.warnings.push('Videos are WebM, which many iPhones won\'t play, because the MP4 encoder isn\'t installed. Run the task-setup skill.');
    const browser = await pw.chromium.launch();
    try {
      for (const v of VIDEOS) {
        const options = v.device ? device(pw, v.device, 0).options : { viewport: v.viewport };
        const steps = (v.name === 'Mobile' && spec.video.mobileSteps) || spec.video.steps || [{ goto: spec.video.path }, { tour: true }];
        const context = await browser.newContext({ ...options, recordVideo: { dir: tmp, size: options.viewport } });
        context.setDefaultTimeout(15000);
        const page = await context.newPage();
        try {
          await run(page, spec.login, spec.baseUrl);
          const failed = await run(page, steps, spec.baseUrl, spec.video.expectStatus);
          result.errors.push(...failed.map((f) => `${v.name} video: ${f}`));
          await page.waitForTimeout(1000);
        } catch (e) {
          result.errors.push(`${v.name} video: ${firstLine(e)}`);
        }
        await context.close();
        const base = path.join(dir, `${safe(spec.video.name || 'Walkthrough')} - ${v.name}`);
        const webm = path.join(tmp, `${v.name}.webm`);
        await page.video().saveAs(webm);
        // A retake replaces the earlier video in either format.
        for (const ext of ['.mp4', '.webm']) fs.rmSync(base + ext, { force: true });
        let file = `${base}.webm`;
        if (ffmpeg) {
          try {
            toMp4(ffmpeg, webm, `${base}.mp4`);
            file = `${base}.mp4`;
          } catch (e) {
            fs.rmSync(`${base}.mp4`, { force: true });
            result.warnings.push(`${v.name} video kept as WebM, because the MP4 conversion failed: ${firstLine(e)}`);
          }
        }
        if (file.endsWith('.webm')) fs.copyFileSync(webm, file);
        result.videos.push(path.relative(out, file));
      }
    } finally {
      await browser.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  result.ok = result.errors.length === 0;
  return result;
}

// Renders a text log as a terminal-style image, for tasks without a UI.
async function text(ctx, opts) {
  const input = required(opts, 'in');
  const output = path.resolve(required(opts, 'out'));
  let lines = fs.readFileSync(input, 'utf8').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split(/\r?\n/);
  if (lines.length > MAX_LOG_LINES) {
    const half = MAX_LOG_LINES / 2;
    lines = [...lines.slice(0, half), `… ${lines.length - MAX_LOG_LINES} lines omitted …`, ...lines.slice(-half)];
  }
  const title = opts.title || path.basename(input);
  const html = `<!doctype html><meta charset="utf-8"><style>
    body { margin: 0; background: #1e1e1e; color: #d4d4d4; font: 13px/1.5 Consolas, "Cascadia Mono", Menlo, monospace; }
    header { background: #2d2d2d; color: #fff; padding: 10px 16px; font: 600 14px system-ui, sans-serif; border-bottom: 1px solid #444; }
    pre { margin: 0; padding: 16px; white-space: pre-wrap; word-break: break-word; }
  </style><header>${escapeHtml(title)}</header><pre>${escapeHtml(lines.join('\n'))}</pre>`;
  const browser = await playwright(ctx.data).chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 400 } });
    await page.setContent(html);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    await page.screenshot({ path: output, fullPage: true });
  } finally {
    await browser.close();
  }
  return { ok: true, image: output };
}

function device(pw, d, index) {
  if (typeof d === 'string') {
    const preset = pw.devices[d];
    if (!preset) {
      const known = Object.keys(pw.devices).filter((n) => !n.includes('landscape'));
      throw new Error(`Unknown device "${d}". Known devices: ${known.join(', ')}`);
    }
    const { defaultBrowserType, ...options } = preset;
    return { index, name: d, engine: defaultBrowserType, options };
  }
  const options = { viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor || 1, isMobile: !!d.isMobile, hasTouch: !!d.hasTouch };
  return { index, name: d.name, engine: d.engine || 'chromium', options };
}

// Where a goto step leads. The app can run under a path, so with the baseUrl http://localhost:3000/app
// both /cart and /app/cart lead to /app/cart.
function address(target, baseUrl) {
  if (!baseUrl || /^[a-z][a-z\d+.-]*:/i.test(target)) return target;
  const base = new URL(baseUrl);
  // A file at the end, such as /index.html, is a page rather than the app's path.
  const under = base.pathname.replace(/\/[^/]*\.[^/]*$/, '').replace(/\/+$/, '');
  const inside = target === under || ['/', '?', '#'].some((c) => target.startsWith(under + c));
  return new URL(target.startsWith('/') && !inside ? under + target : target, `${base.origin}${under}/`).href;
}

// Runs the steps, and returns a line for each page that answered with an HTTP error.
async function run(page, steps = [], baseUrl, expectStatus) {
  const failed = [];
  for (const step of steps) {
    const [action, value] = Object.entries(step)[0] || [];
    const [a, b] = Array.isArray(value) ? value : [value];
    switch (action) {
      case 'goto': {
        const url = address(a, baseUrl);
        const status = (await page.goto(url, { waitUntil: 'load' }))?.status();
        if (status >= 400 && status !== expectStatus) failed.push(`${url} answered with HTTP ${status}`);
        break;
      }
      case 'click': await page.click(a); break;
      case 'fill': await page.fill(a, expand(b)); break;
      case 'press': await (b === undefined ? page.keyboard.press(a) : page.press(a, b)); break;
      case 'hover': await page.hover(a); break;
      case 'select': await page.selectOption(a, expand(b)); break;
      case 'check': await page.check(a); break;
      case 'waitFor': await page.waitForSelector(a); break;
      case 'wait': await page.waitForTimeout(Number(a)); break;
      case 'scroll': await page.mouse.wheel(0, Number(a)); break;
      case 'tour': await tour(page); break;
      default: throw new Error(`Unknown step ${JSON.stringify(step)}`);
    }
  }
  return failed;
}

// Scrolls smoothly to the bottom of the page and back to the top, pausing at each end. A page that
// scrolls inside a container instead of the window has that container scrolled.
async function tour(page) {
  await settle(page);
  await page.waitForTimeout(800);
  await page.evaluate(async ({ speed, max }) => {
    const root = document.scrollingElement;
    const scrollable = (el) => el.scrollHeight - el.clientHeight > 50
      && (el === root || (/(auto|scroll)/.test(getComputedStyle(el).overflowY) && el.clientHeight > innerHeight / 3));
    const el = [root, ...document.querySelectorAll('body *')].filter((x) => x && scrollable(x))
      .sort((a, b) => b.clientHeight * b.scrollHeight - a.clientHeight * a.scrollHeight)[0];
    if (!el) return;
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    const glide = (to, ms) => new Promise((done) => {
      const from = el.scrollTop;
      const start = performance.now();
      const frame = (now) => {
        const t = Math.min(1, (now - start) / ms);
        const eased = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
        el.scrollTop = from + (to() - from) * eased;
        if (t < 1) requestAnimationFrame(frame); else done();
      };
      requestAnimationFrame(frame);
    });
    // Lazy-loaded content can grow the page mid-scroll, so the bottom is re-read every frame.
    const bottom = () => el.scrollHeight - el.clientHeight;
    const down = Math.min(max, Math.max(1500, (bottom() / speed) * 1000));
    await glide(bottom, down);
    await pause(1200);
    await glide(() => 0, Math.min(4000, down / 2));
    await pause(600);
  }, { speed: TOUR_SPEED, max: TOUR_MAX });
}

async function settle(page) {
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
  await page.evaluate(() => document.fonts?.ready).catch(() => {});
  await page.waitForTimeout(300);
}

// ${NAME} in a step value reads an environment variable, so login steps needn't hold passwords.
const expand = (v) => String(v).replace(/\$\{(\w+)\}/g, (_, name) => process.env[name] ?? '');
const safe = (name) => String(name || 'Page').replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').trim();
const firstLine = (e) => String(e?.message || e).split('\n')[0];
const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function required(opts, name) {
  if (!opts[name]) throw new Error(`Missing --${name}`);
  return opts[name];
}

const commands = { check, install, shots, text };
try {
  const { command, opts } = parseArgs(process.argv.slice(2), ['browsers', 'mp4']);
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
