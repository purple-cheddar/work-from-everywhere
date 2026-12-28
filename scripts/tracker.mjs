#!/usr/bin/env node
// Google Drive and Sheets side of the /work-from-everywhere workflow, done through the gws CLI.
//
//   node tracker.mjs <command> --data <plugin data dir> --session <session id> [options]
//
//   check                                   Show the Google account gws is signed in to
//   ensure --module M                       Create the Drive folder, spreadsheet and module tab if missing
//   start  --module M --title T --description D --context C [--status "To Do"]
//                                           Add a task row (status defaults to In Progress)
//   status --status S [--remark R]          Change the status; the remark is appended with a timestamp
//   branch [--repo DIR] [--title T] [--allow-dirty] [--include-commits | --from-base] [--stack]
//                                           Switch the project's git repository to a new task branch
//   pr     [--repo DIR] [--message M] [--summary S] [--allow-secrets]
//                                           Commit the task's changes, push the branch, open a GitHub
//                                           pull request and put its link in the sheet
//   done   --proof-dir DIR [--remark R] [--title T] [--replace]
//                                           Upload proof, share the folder, mark the task Complete,
//                                           and add the proof link to the task's pull request
//   show                                    List the tasks this session has touched
//   cleanup [--days 30] [--delete]          List the local proof of tasks delivered more than --days
//                                           ago, which is also in Google Drive; --delete removes it
//
// status, branch, pr and done act on this session's open task unless --module and --task are given,
// which also works for a task another session started.
// Every command prints one JSON object and exits 0 on success, 1 on failure. When the Google
// sign-in has expired, the JSON also has "code": "auth"; when Google can't be reached, "offline".

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from './lib/args.mjs';
import { modifiedAt, readJson, sleepSync, withLock, writeJson } from './lib/files.mjs';
import { offline, runGws } from './lib/gws.mjs';
import {
  branchExists, changes, commitsBeyond, currentBranch, fetchBranch, gh, ghProblem, git, hasOrigin, prBase, repoRoot, secretFiles, slug, tryGit,
} from './lib/git.mjs';
import { allTasks, currentTasks, findTask, rememberTask } from './lib/tasks.mjs';

const FOLDER_NAME = 'Agent Tasks';
const SPREADSHEET_NAME = 'Ai Tasks';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const SHEET_MIME = 'application/vnd.google-apps.spreadsheet';
const STATUSES = ['To Do', 'In Progress', 'Pending', 'Complete', 'Blocked'];
const SIGN_IN_AGAIN = 'The Google sign-in has expired or is missing (many company accounts must sign in again every 16 hours). '
  + 'Sign the user in again as the "Google sign-in" section of the work-from-everywhere skill describes, then run this command again.';
const CONFIG_FILE = '.claude/work-from-everywhere.json';
// The pull request's proof line until the task is delivered.
const PROOF_PENDING = '**Proof:** added when the task is delivered.';

// The sheet template: header color, a lighter tint for the column body, width in pixels.
const COLUMNS = [
  { name: 'Task No', header: '#37474F', tint: '#ECEFF1', width: 80 },
  { name: 'Description', header: '#1565C0', tint: '#E3F2FD', width: 360, wrap: true },
  { name: 'Status', header: '#6A1B9A', tint: '#F3E5F5', width: 130 },
  { name: 'Context Source', header: '#00838F', tint: '#E0F7FA', width: 240, wrap: true },
  { name: 'Assign datetime', header: '#2E7D32', tint: '#E8F5E9', width: 150, datetime: true },
  { name: 'Complete Datetime', header: '#558B2F', tint: '#F1F8E9', width: 150, datetime: true },
  { name: 'Proof Link', header: '#EF6C00', tint: '#FFF3E0', width: 280 },
  { name: 'PR Link', header: '#283593', tint: '#E8EAF6', width: 280 },
  { name: 'Remark', header: '#AD1457', tint: '#FCE4EC', width: 320, wrap: true },
  { name: 'Session', header: '#4E342E', tint: '#EFEBE9', width: 290 },
];
const COLUMN_LETTER = Object.fromEntries(COLUMNS.map((c, i) => [c.name, String.fromCharCode(65 + i)]));
const STATUS_INDEX = COLUMNS.findIndex((c) => c.name === 'Status');

// Status cell colors: [background, text].
const STATUS_COLORS = {
  'To Do': ['#E0E0E0', '#424242'],
  'In Progress': ['#BBDEFB', '#0D47A1'],
  Pending: ['#FFE082', '#5D4037'],
  Complete: ['#C8E6C9', '#1B5E20'],
  Blocked: ['#FFCDD2', '#B71C1C'],
};

// ---------- gws ----------

const gws = (...args) => gwsIn(undefined, ...args);

// Google errors that go away by themselves: rate limits and server errors.
const temporary = (error) => error?.code === 429 || error?.code >= 500 || /rateLimit/i.test(error?.reason || '');
// Calls that can safely run again: reads, and sharing, which has the same result twice.
const repeatable = (args) => args.includes('get') || args.includes('list') || args[1] === 'permissions';

// gws only uploads files inside its working directory, so uploads run from the file's folder.
function gwsIn(cwd, ...args) {
  let r = runGws(args, { cwd });
  for (const wait of [1000, 3000]) {
    if (!repeatable(args) || !temporary(r.json?.error)) break;
    sleepSync(wait);
    r = runGws(args, { cwd });
  }
  if (r.missing) throw new Error('gws is not installed. Run the task-setup skill.');
  if (r.status === 0 && !r.json?.error) return r.json ?? { raw: r.text };
  const detail = r.json?.error?.message || r.stderr || r.text || `exit code ${r.status}`;
  if (offline(r)) throw Object.assign(new Error(`Google couldn't be reached. Check the internet connection, then run this command again: ${detail}`), { code: 'offline' });
  if (r.status === 2) throw Object.assign(new Error(SIGN_IN_AGAIN), { code: 'auth' });
  throw Object.assign(new Error(`gws ${args.slice(0, 3).join(' ')} failed: ${detail}`), { google: r.json?.error });
}

const params = (p) => ['--params', JSON.stringify(p)];
const body = (b) => ['--json', JSON.stringify(b)];

// ---------- Drive ----------

const quote = (s) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
const folderUrl = (id) => `https://drive.google.com/drive/folders/${id}?usp=sharing`;
const sheetUrl = (id) => `https://docs.google.com/spreadsheets/d/${id}/edit`;

function findFolder(name, parentId) {
  const { files = [] } = gws('drive', 'files', 'list', ...params({
    q: `name = '${quote(name)}' and mimeType = '${FOLDER_MIME}' and '${parentId}' in parents and trashed = false`,
    fields: 'files(id)',
    orderBy: 'createdTime',
    pageSize: 10,
  }));
  return files[0]?.id;
}

function createFolder(name, parentId) {
  return gws('drive', 'files', 'create', ...params({ fields: 'id' }),
    ...body({ name, mimeType: FOLDER_MIME, parents: [parentId] })).id;
}

const ensureFolder = (name, parentId) => findFolder(name, parentId) || createFolder(name, parentId);

// Only "not found" means a file is gone. Any other error stops the command, because taking it for a
// missing file would create a second Agent Tasks folder.
function exists(fileId) {
  if (!fileId) return false;
  try {
    return !gws('drive', 'files', 'get', ...params({ fileId, fields: 'id,trashed' })).trashed;
  } catch (error) {
    if (error.google?.code === 404) return false;
    throw error;
  }
}

// The Agent Tasks folder and the Ai Tasks spreadsheet. Their IDs are cached in the plugin's data
// folder so a same-named file someone shares with the user is never picked up by mistake.
function workspace(ctx) {
  const cacheFile = path.join(ctx.data, 'drive.json');
  const cache = readJson(cacheFile, {});
  const folderId = exists(cache.folderId) ? cache.folderId : ensureFolder(FOLDER_NAME, 'root');
  let spreadsheetId = exists(cache.spreadsheetId) ? cache.spreadsheetId : null;
  if (!spreadsheetId) {
    const { files = [] } = gws('drive', 'files', 'list', ...params({
      q: `name = '${quote(SPREADSHEET_NAME)}' and mimeType = '${SHEET_MIME}' and 'me' in owners and trashed = false`,
      fields: 'files(id,parents)',
      orderBy: 'createdTime',
      pageSize: 10,
    }));
    spreadsheetId = (files.find((f) => f.parents?.includes(folderId)) || files[0])?.id;
    spreadsheetId ??= gws('drive', 'files', 'create', ...params({ fields: 'id' }),
      ...body({ name: SPREADSHEET_NAME, mimeType: SHEET_MIME, parents: [folderId] })).id;
  }
  writeJson(cacheFile, { folderId, spreadsheetId });
  return { folderId, spreadsheetId };
}

// Uploads a proof folder, mirroring subfolders. Files starting with _ or . stay local.
function upload(dir, folderId, replace, prefix = '') {
  const { files: children = [] } = gws('drive', 'files', 'list', ...params({
    q: `'${folderId}' in parents and trashed = false`,
    fields: 'files(id,name,mimeType)',
    pageSize: 1000,
  }));
  const existing = new Map(children.map((f) => [f.name, f]));
  const results = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (/^[._]/.test(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const old = existing.get(entry.name);
    if (entry.isDirectory()) {
      const sub = old?.mimeType === FOLDER_MIME ? old.id : createFolder(entry.name, folderId);
      results.push(...upload(full, sub, replace, `${prefix}${entry.name}/`));
    } else if (old && !replace) {
      results.push({ file: prefix + entry.name, action: 'skipped' });
    } else if (old) {
      gwsIn(dir, 'drive', 'files', 'update', ...params({ fileId: old.id, fields: 'id' }), '--upload', entry.name);
      results.push({ file: prefix + entry.name, action: 'replaced' });
    } else {
      gwsIn(dir, 'drive', '+upload', entry.name, '--parent', folderId);
      results.push({ file: prefix + entry.name, action: 'uploaded' });
    }
  }
  return results;
}

// "Anyone with the link" can view. Workspace admins can block public links; then fall back to
// everyone in the user's company domain.
function share(fileId) {
  const grant = (who) => gws('drive', 'permissions', 'create', ...params({ fileId, fields: 'id' }),
    ...body({ role: 'reader', allowFileDiscovery: false, ...who }));
  try {
    grant({ type: 'anyone' });
    return { scope: 'anyone' };
  } catch (error) {
    // Google refuses a public link with a 400 or 403. Anything else isn't the admin's doing.
    if (![400, 403].includes(error.google?.code) || temporary(error.google)) throw error;
    const { user } = gws('drive', 'about', 'get', ...params({ fields: 'user(emailAddress)' }));
    const domain = user.emailAddress.split('@')[1];
    if (!domain || /^(gmail|googlemail)\.com$/i.test(domain)) throw error;
    grant({ type: 'domain', domain });
    return { scope: 'domain', domain, reason: error.message };
  }
}

// ---------- Sheets ----------

const a1 = (tab, range) => `'${tab.replace(/'/g, "''")}'!${range}`;
// Keep Sheets from reading text that starts with = + - @ as a formula.
const text = (v) => (/^[=+\-@]/.test(v) ? `'${v}` : v);

function hex(color) {
  const n = parseInt(color.slice(1), 16);
  return { red: (n >> 16) / 255, green: ((n >> 8) & 255) / 255, blue: (n & 255) / 255 };
}

// Everything below the header row in one column, however many rows the tab grows to.
const columnBody = (sheetId, column) => ({ sheetId, startRowIndex: 1, startColumnIndex: column, endColumnIndex: column + 1 });

// Column i's header cell, body format and width.
function columnRequests(sheetId, i) {
  const c = COLUMNS[i];
  const format = { backgroundColor: hex(c.tint), verticalAlignment: 'TOP', wrapStrategy: c.wrap ? 'WRAP' : 'CLIP' };
  if (c.datetime) format.numberFormat = { type: 'DATE_TIME', pattern: 'yyyy-mm-dd hh:mm' };
  return [
    {
      updateCells: {
        range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: i, endColumnIndex: i + 1 },
        rows: [{
          values: [{
            userEnteredValue: { stringValue: c.name },
            userEnteredFormat: {
              backgroundColor: hex(c.header),
              horizontalAlignment: 'CENTER',
              verticalAlignment: 'MIDDLE',
              textFormat: { bold: true, foregroundColor: hex('#FFFFFF') },
            },
          }],
        }],
        fields: 'userEnteredValue,userEnteredFormat',
      },
    },
    { repeatCell: { range: columnBody(sheetId, i), cell: { userEnteredFormat: format }, fields: `userEnteredFormat(${Object.keys(format).join(',')})` } },
    { updateDimensionProperties: { range: { sheetId, dimension: 'COLUMNS', startIndex: i, endIndex: i + 1 }, properties: { pixelSize: c.width }, fields: 'pixelSize' } },
  ];
}

function templateRequests(sheetId) {
  const requests = [
    { updateSheetProperties: { properties: { sheetId, gridProperties: { frozenRowCount: 1 } }, fields: 'gridProperties.frozenRowCount' } },
    { updateDimensionProperties: { range: { sheetId, dimension: 'ROWS', startIndex: 0, endIndex: 1 }, properties: { pixelSize: 34 }, fields: 'pixelSize' } },
  ];
  COLUMNS.forEach((c, i) => requests.push(...columnRequests(sheetId, i)));
  requests.push({
    setDataValidation: {
      range: columnBody(sheetId, STATUS_INDEX),
      rule: { condition: { type: 'ONE_OF_LIST', values: STATUSES.map((s) => ({ userEnteredValue: s })) }, strict: true, showCustomUi: true },
    },
  });
  STATUSES.forEach((status, index) => {
    const [background, foreground] = STATUS_COLORS[status];
    requests.push({
      addConditionalFormatRule: {
        index,
        rule: {
          ranges: [columnBody(sheetId, STATUS_INDEX)],
          booleanRule: {
            condition: { type: 'TEXT_EQ', values: [{ userEnteredValue: status }] },
            format: { backgroundColor: hex(background), textFormat: { bold: true, foregroundColor: hex(foreground) } },
          },
        },
      },
    });
  });
  return requests;
}

// Finds the module's tab, creating it from the template if needed. A brand-new spreadsheet's
// empty default tab becomes the first module tab. A tab made by an older version of the plugin
// gets the columns added since then, in their place.
function ensureTab(spreadsheetId, tab) {
  const { sheets } = gws('sheets', 'spreadsheets', 'get', ...params({ spreadsheetId, fields: 'sheets(properties(sheetId,title))' }));
  const tabs = sheets.map((s) => s.properties);
  const found = tabs.find((t) => t.title === tab);
  if (found) {
    addMissingColumns(spreadsheetId, found);
    return;
  }
  const requests = [];
  let sheetId;
  const lone = tabs.length === 1 ? tabs[0] : null;
  const loneIsEmpty = lone && !gws('sheets', 'spreadsheets', 'values', 'get', ...params({ spreadsheetId, range: a1(lone.title, 'A1:Z20') })).values;
  if (loneIsEmpty) {
    sheetId = lone.sheetId;
    requests.push(
      { updateSheetProperties: { properties: { sheetId, title: tab }, fields: 'title' } },
      { updateSpreadsheetProperties: { properties: { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }, fields: 'timeZone' } },
    );
  } else {
    const taken = new Set(tabs.map((t) => t.sheetId));
    do sheetId = 1 + Math.floor(Math.random() * 2_000_000_000); while (taken.has(sheetId));
    requests.push({ addSheet: { properties: { sheetId, title: tab } } });
  }
  requests.push(...templateRequests(sheetId));
  gws('sheets', 'spreadsheets', 'batchUpdate', ...params({ spreadsheetId }), ...body({ requests }));
}

function addMissingColumns(spreadsheetId, { sheetId, title }) {
  const { values = [] } = gws('sheets', 'spreadsheets', 'values', 'get', ...params({ spreadsheetId, range: a1(title, '1:1') }));
  const header = values[0] || [];
  if (!header.length || COLUMNS.every((c) => header.includes(c.name))) return;
  const requests = [];
  COLUMNS.forEach((c, i) => {
    if (header.includes(c.name)) return;
    // Inserting a column moves the ones to its right, with their data, along by one.
    requests.push({ insertDimension: { range: { sheetId, dimension: 'COLUMNS', startIndex: i, endIndex: i + 1 }, inheritFromBefore: false } });
    requests.push(...columnRequests(sheetId, i));
    header.splice(i, 0, c.name);
  });
  gws('sheets', 'spreadsheets', 'batchUpdate', ...params({ spreadsheetId }), ...body({ requests }));
}

function taskNumbers(spreadsheetId, tab) {
  const { values = [] } = gws('sheets', 'spreadsheets', 'values', 'get', ...params({ spreadsheetId, range: a1(tab, 'A2:A') }));
  return values.map((row) => Number(row[0]));
}

// The workspace and the task's row, after making sure its tab has every column.
function openRow(ctx, task) {
  const ws = workspace(ctx);
  ensureTab(ws.spreadsheetId, task.module);
  return { ws, row: rowOf(ws.spreadsheetId, task.module, task.taskNo) };
}

function rowOf(spreadsheetId, tab, taskNo) {
  const index = taskNumbers(spreadsheetId, tab).indexOf(Number(taskNo));
  if (index < 0) throw new Error(`Task ${taskNo} isn't in the "${tab}" tab`);
  return index + 2;
}

function readCell(spreadsheetId, tab, row, column) {
  const { values = [] } = gws('sheets', 'spreadsheets', 'values', 'get', ...params({ spreadsheetId, range: a1(tab, `${COLUMN_LETTER[column]}${row}`) }));
  return values[0]?.[0] ?? '';
}

function writeCells(spreadsheetId, tab, row, cells) {
  const data = Object.entries(cells).map(([column, value]) => ({ range: a1(tab, `${COLUMN_LETTER[column]}${row}`), values: [[value]] }));
  gws('sheets', 'spreadsheets', 'values', 'batchUpdate', ...params({ spreadsheetId }), ...body({ valueInputOption: 'USER_ENTERED', data }));
}

// Remarks accumulate, one timestamped line per update.
function withRemark(spreadsheetId, tab, row, status, remark) {
  const old = readCell(spreadsheetId, tab, row, 'Remark');
  const line = `[${now().slice(0, 16)}] ${status}: ${remark}`;
  return text(old ? `${old}\n${line}` : line);
}

// ---------- session state ----------

const remember = (ctx, task) => rememberTask(ctx.data, ctx.session, task);

// The task to act on: the one named with --module and --task, whichever session started it, or this
// session's open task. A task another session has taken over is only used when it's named.
function currentTask(ctx, opts) {
  const titled = (task) => (opts.title ? { ...task, title: opts.title } : task);
  if (opts.module && opts.task) {
    const task = { module: opts.module, taskNo: Number(opts.task) };
    if (!Number.isInteger(task.taskNo)) throw new Error('--task needs the task number');
    return titled(findTask(ctx.data, task) || task);
  }
  const open = currentTasks(ctx.data, ctx.session)
    .filter((t) => t.mine && t.status !== 'Complete')
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const task = open.find((t) => t.status === 'In Progress') || open[0];
  if (!task) throw new Error('This session has no open task. Pass --module and --task.');
  return titled(task);
}

// Sessions on this computer take turns here, so two tasks started at once get their own numbers.
const inTurn = (ctx, work) => withLock(path.join(ctx.data, 'tracker.lock'), work);

// ---------- commands ----------

function check() {
  const { user } = gws('drive', 'about', 'get', ...params({ fields: 'user(emailAddress,displayName)' }));
  return { ok: true, account: user.emailAddress, name: user.displayName };
}

function ensure(ctx, opts) {
  required(opts, 'module');
  const ws = inTurn(ctx, () => {
    const found = workspace(ctx);
    ensureTab(found.spreadsheetId, opts.module);
    return found;
  });
  return { ok: true, module: opts.module, folderUrl: folderUrl(ws.folderId), spreadsheetUrl: sheetUrl(ws.spreadsheetId) };
}

function start(ctx, opts) {
  required(opts, 'module', 'title', 'description', 'context');
  const status = opts.status || 'In Progress';
  if (!['To Do', 'In Progress'].includes(status)) throw new Error('A new task starts as "To Do" or "In Progress"');
  return inTurn(ctx, () => addTask(ctx, opts, status));
}

function addTask(ctx, opts, status) {
  const ws = workspace(ctx);
  ensureTab(ws.spreadsheetId, opts.module);
  const taskNo = Math.max(0, ...taskNumbers(ws.spreadsheetId, opts.module).filter(Number.isFinite)) + 1;
  const cells = {
    'Task No': taskNo,
    Description: text(opts.description),
    Status: status,
    'Context Source': text(opts.context),
    'Assign datetime': now(),
    Session: `'${ctx.session}`,
  };
  const row = COLUMNS.map((c) => cells[c.name] ?? '');
  const lastColumn = COLUMN_LETTER[COLUMNS.at(-1).name];
  gws('sheets', 'spreadsheets', 'values', 'append',
    ...params({ spreadsheetId: ws.spreadsheetId, range: a1(opts.module, `A:${lastColumn}`), valueInputOption: 'USER_ENTERED', insertDataOption: 'OVERWRITE' }),
    ...body({ values: [row] }));
  remember(ctx, { module: opts.module, taskNo, title: opts.title, status });
  return { ok: true, taskNo, module: opts.module, title: opts.title, status, spreadsheetUrl: sheetUrl(ws.spreadsheetId) };
}

function status(ctx, opts) {
  required(opts, 'status');
  if (!STATUSES.includes(opts.status)) throw new Error(`Status must be one of: ${STATUSES.join(', ')}`);
  if (opts.status === 'Complete') throw new Error('Complete needs proof: use the done command');
  const task = currentTask(ctx, opts);
  const { ws, row } = openRow(ctx, task);
  const cells = { Status: opts.status };
  if (opts.remark) cells.Remark = withRemark(ws.spreadsheetId, task.module, row, opts.status, opts.remark);
  writeCells(ws.spreadsheetId, task.module, row, cells);
  remember(ctx, { ...task, status: opts.status });
  return {
    ok: true,
    taskNo: task.taskNo,
    module: task.module,
    status: opts.status,
    // A queued task gets its branch when its turn comes, not when it's logged.
    ...(opts.status === 'In Progress' && !task.branch && { note: 'This task has no branch yet. If the project uses pull requests, run the branch command before changing any files, unless the user chose to work without a branch.' }),
    spreadsheetUrl: sheetUrl(ws.spreadsheetId),
  };
}

function done(ctx, opts) {
  required(opts, 'proof-dir');
  const dir = path.resolve(opts['proof-dir']);
  if (!fs.existsSync(dir)) throw new Error(`Proof folder not found: ${dir}`);
  const task = currentTask(ctx, opts);
  const { title } = task;
  if (!title) throw new Error('Pass --title with the task\'s title; it names the Drive folder');
  const { ws, row } = openRow(ctx, task);

  const moduleFolder = ensureFolder(task.module, ws.folderId);
  const name = `${String(task.taskNo).padStart(3, '0')} - ${title.replace(/\s+/g, ' ').trim()}`.slice(0, 120);
  const taskFolder = ensureFolder(name, moduleFolder);
  const files = upload(dir, taskFolder, opts.replace === true);
  if (!files.length) throw new Error(`No proof files to upload in ${dir}`);
  const sharing = share(taskFolder);

  let remark = opts.remark || 'Delivered';
  if (sharing.scope === 'domain') remark += ` (Public links are blocked for this account, so the proof is shared with ${sharing.domain} only.)`;
  const proofLink = folderUrl(taskFolder);
  writeCells(ws.spreadsheetId, task.module, row, {
    Status: 'Complete',
    'Complete Datetime': now(),
    'Proof Link': proofLink,
    Remark: withRemark(ws.spreadsheetId, task.module, row, 'Complete', remark),
  });
  remember(ctx, { ...task, status: 'Complete', proofLink });
  const prNote = task.prUrl ? addProofToPr(task.prUrl, proofLink) : undefined;
  return {
    ok: true,
    taskNo: task.taskNo,
    module: task.module,
    status: 'Complete',
    proofLink,
    ...(task.prUrl && { prUrl: task.prUrl }),
    ...(prNote && { prNote }),
    sharing: sharing.scope,
    ...(sharing.reason && { sharingNote: sharing.reason }),
    uploaded: files,
    spreadsheetUrl: sheetUrl(ws.spreadsheetId),
  };
}

// ---------- git ----------

const repoOf = (opts) => repoRoot(opts.repo || process.cwd());
const branchName = (task) => `task/${slug(task.module, 20)}-${String(task.taskNo).padStart(3, '0')}-${slug(task.title)}`;
const TASK_BRANCH = /^task\/.+-\d{3,}-/;

function branch(ctx, opts) {
  const task = currentTask(ctx, opts);
  const root = repoOf(opts);
  if (!root) return { ok: true, skipped: 'The project is not a git repository, so the task gets no branch or pull request' };
  if (!task.branch && !task.title) {
    throw new Error(`This computer has no record of ${task.module} #${task.taskNo}. Add --title with the task's title, which names its branch`);
  }
  const current = currentBranch(root);
  const name = task.branch || branchName(task);
  if (current === name) {
    const base = task.base || prBase(root, null);
    if (!task.branch) remember(ctx, { ...task, branch: name, base });
    return { ok: true, branch: name, base, switched: false };
  }
  if (!current) return { ok: true, skipped: 'The repository is not on a branch (detached HEAD), so the task gets no branch or pull request' };
  // The plugin's own config file, which the first task in a project adds, isn't the user's work.
  const dirty = changes(root).filter((line) => line.slice(3) !== CONFIG_FILE);
  if (dirty.length && !opts['allow-dirty']) {
    return {
      ok: false,
      code: 'dirty',
      error: `The repository has ${dirty.length} uncommitted change(s) on ${current}. A task branch would carry them into the task's pull request.`,
      files: dirty.slice(0, 20),
    };
  }
  if (branchExists(root, name)) {
    git(root, 'switch', '--quiet', name);
    const base = task.base || prBase(root, null);
    remember(ctx, { ...task, branch: name, base });
    return { ok: true, branch: name, base, switched: true, carried: dirty.length };
  }

  const start = startingPoint(ctx, opts, root, current);
  if (start.ok === false) return start;
  git(root, 'switch', '--quiet', '--no-track', '-c', name, ...(start.from ? [start.from] : []));
  remember(ctx, { ...task, branch: name, base: start.base });
  return { ok: true, branch: name, base: start.base, switched: true, carried: dirty.length, ...(start.note && { note: start.note }) };
}

// Where a new task branch starts, and the branch its pull request merges into. `from` is empty when
// it starts from the current commit.
function startingPoint(ctx, opts, root, current) {
  const online = hasOrigin(root);
  const previous = allTasks(ctx.data).findLast((t) => t.branch === current) || (TASK_BRANCH.test(current) ? {} : null);
  if (previous && !opts.stack) {
    // Still on an earlier task's branch. Each task's pull request goes to the project's own branch,
    // because one that targets a merged task branch never reaches it.
    const base = online ? prBase(root, previous.base) : previous.base;
    if (base && base !== current) {
      if (online) fetchBranch(root, base);
      const from = [`origin/${base}`, base].find((ref) => tryGit(root, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`) !== null);
      if (from) return { base, from, note: `Started from ${from}, not from ${current}, which belongs to another task. That task's work is only here once its pull request is merged.` };
    }
  }

  const base = prBase(root, current);
  if (!online || opts.stack) return { base };
  fetchBranch(root, base);
  const commits = commitsBeyond(root, base);
  if (!commits.length || opts['include-commits']) return { base };
  if (opts['from-base']) return { base, from: `origin/${base}` };
  return {
    ok: false,
    code: 'unpushed',
    error: `${current} has ${commits.length} commit(s) that ${base} on GitHub doesn't have. A task branch would carry them into the task's pull request.`,
    base,
    commits: commits.slice(0, 20),
  };
}

function pr(ctx, opts) {
  const task = currentTask(ctx, opts);
  if (!task.branch) return { ok: true, skipped: 'This task has no branch, so there is no pull request to open. If the project uses pull requests, run the branch command, then this one again' };
  const root = repoOf(opts);
  if (!root) throw new Error('The project is not a git repository. Pass --repo with its folder');
  const current = currentBranch(root);
  if (current !== task.branch) throw new Error(`The repository is on ${current || 'a detached HEAD'}, not the task branch ${task.branch}. Switch back to it first`);

  let committed = null;
  const uncommitted = changes(root);
  const secrets = secretFiles(uncommitted);
  if (secrets.length && !opts['allow-secrets']) {
    return {
      ok: false,
      code: 'secrets',
      error: `${secrets.length} new file(s) look like they hold passwords or keys, and would be pushed to GitHub with the task. Nothing was committed.`,
      files: secrets.slice(0, 20),
    };
  }
  if (uncommitted.length) {
    git(root, 'add', '--all');
    git(root, 'commit', '--quiet', '-m', opts.message || task.title || task.branch);
    committed = git(root, 'rev-parse', '--short', 'HEAD');
  }
  // Checked again here, for tasks branched before the base fell back to the remote's default branch.
  if (!hasOrigin(root)) {
    return { ok: true, branch: task.branch, committed, pushed: false, skipped: 'The repository has no "origin" remote, so the branch stays on this computer' };
  }
  const base = prBase(root, task.base);
  fetchBranch(root, base);
  if (!commitsBeyond(root, base).length) return { ok: true, branch: task.branch, skipped: `The branch has no commits beyond ${base}, so there is no pull request` };
  git(root, 'push', '--quiet', '--set-upstream', 'origin', task.branch);
  const problem = ghProblem(root);
  if (problem) return { ok: true, branch: task.branch, committed, pushed: true, skipped: `${problem}. The branch is pushed, but no pull request was opened` };

  const { ws, row } = openRow(ctx, task);
  let prUrl = existingPr(root, task.branch);
  const created = !prUrl;
  if (created) {
    const summary = opts.summary || readCell(ws.spreadsheetId, task.module, row, 'Description');
    const prBody = [
      summary,
      '',
      `**Task:** ${task.module} #${task.taskNo} in the [Ai Tasks sheet](${sheetUrl(ws.spreadsheetId)})`,
      task.proofLink ? `**Proof:** ${task.proofLink}` : PROOF_PENDING,
    ].join('\n');
    const out = gh(root, ['pr', 'create', '--base', base, '--head', task.branch, '--title', task.title || task.branch, '--body', prBody]);
    prUrl = out.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('https://')).pop();
    if (!prUrl) throw new Error(`gh pr create didn't print the pull request's link: ${out}`);
  }
  writeCells(ws.spreadsheetId, task.module, row, { 'PR Link': prUrl });
  remember(ctx, { ...task, base, prUrl });
  return { ok: true, branch: task.branch, base, committed, pushed: true, prUrl, created };
}

function existingPr(root, head) {
  try {
    return JSON.parse(gh(root, ['pr', 'list', '--head', head, '--state', 'open', '--json', 'url', '--limit', '1']) || '[]')[0]?.url || null;
  } catch {
    return null;
  }
}

// Puts the proof link in the pull request's description. A failure is reported rather than thrown,
// because by then the task is already delivered.
function addProofToPr(prUrl, proofLink) {
  try {
    const { body: old = '' } = JSON.parse(gh(undefined, ['pr', 'view', prUrl, '--json', 'body']));
    const line = `**Proof:** ${proofLink}`;
    if (old.includes(line)) return undefined;
    const updated = /^\*\*Proof:\*\*.*$/m.test(old) ? old.replace(/^\*\*Proof:\*\*.*$/m, line) : `${old}\n\n${line}`;
    gh(undefined, ['pr', 'edit', prUrl, '--body', updated]);
    return undefined;
  } catch (error) {
    return `The proof link couldn't be added to the pull request: ${error.message}`;
  }
}

function show(ctx) {
  const tasks = currentTasks(ctx.data, ctx.session).map(({ sessionFile, mine, ...task }) => ({ ...task, ...(!mine && { continuedElsewhere: true }) }));
  const { spreadsheetId } = readJson(path.join(ctx.data, 'drive.json'), {});
  return { ok: true, session: ctx.session, tasks, spreadsheetUrl: spreadsheetId ? sheetUrl(spreadsheetId) : null };
}

// Local proof is a copy of what's in Google Drive. Proof captured after its task was delivered, for
// example a retake that wasn't uploaded, is kept.
function cleanup(ctx, opts) {
  const days = Number(opts.days ?? 30);
  if (!(days >= 0)) throw new Error('--days needs a number');
  const proof = path.join(ctx.data, 'proof');
  const folders = allTasks(ctx.data)
    .filter((t) => t.status === 'Complete' && t.proofLink && Date.now() - Date.parse(t.updatedAt) > days * 86400000)
    .map((t) => ({ module: t.module, taskNo: t.taskNo, title: t.title, delivered: Date.parse(t.updatedAt), dir: path.join(proof, t.module, String(t.taskNo)) }))
    // A module name with .. or a slash in it must never lead outside the proof folder.
    .filter((t) => path.dirname(path.dirname(t.dir)) === proof && modifiedAt(t.dir) !== null)
    .map((t) => ({ ...t, files: filesIn(t.dir) }))
    .filter((t) => t.files.every((s) => s.mtimeMs <= t.delivered));
  if (opts.delete) for (const { dir } of folders) fs.rmSync(dir, { recursive: true, force: true });
  const bytes = (files) => files.reduce((sum, s) => sum + s.size, 0);
  const megabytes = (n) => Math.round(n / 1024 / 102.4) / 10;
  return {
    ok: true,
    deleted: !!opts.delete,
    olderThanDays: days,
    totalMegabytes: megabytes(folders.reduce((sum, t) => sum + bytes(t.files), 0)),
    tasks: folders.map((t) => ({ module: t.module, taskNo: t.taskNo, title: t.title, megabytes: megabytes(bytes(t.files)) })),
  };
}

// ---------- helpers ----------

const filesIn = (dir) => fs.readdirSync(dir, { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? filesIn(path.join(dir, e.name)) : [fs.statSync(path.join(dir, e.name))]));

function now() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function required(opts, ...names) {
  const missing = names.filter((n) => !opts[n]);
  if (missing.length) throw new Error(`Missing ${missing.map((n) => `--${n}`).join(', ')}`);
}

const FLAGS = ['allow-dirty', 'include-commits', 'from-base', 'stack', 'allow-secrets', 'replace', 'delete'];
const commands = { check, ensure, start, status, branch, pr, done, show, cleanup };
try {
  const { command, opts } = parseArgs(process.argv.slice(2), FLAGS);
  if (!commands[command]) throw new Error(`Unknown command "${command}". Use one of: ${Object.keys(commands).join(', ')}`);
  const data = opts.data || process.env.CLAUDE_PLUGIN_DATA;
  if (!data) throw new Error('Pass --data with the plugin data folder');
  const session = opts.session ?? (process.env.CLAUDE_CODE_SESSION_ID || '');
  console.log(JSON.stringify(commands[command]({ data, session }, opts), null, 2));
} catch (error) {
  console.log(JSON.stringify({ ok: false, ...(['auth', 'offline'].includes(error.code) && { code: error.code }), error: error.message }, null, 2));
  process.exitCode = 1;
}
