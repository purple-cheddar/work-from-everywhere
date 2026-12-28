#!/usr/bin/env node
// Stands in for the gws CLI in the tests. Drive and Sheets live in the JSON file FAKE_GWS_STATE.
//
//   FAKE_GWS_FAIL='<call>:<how>'  Fails calls that start with <call>, such as "drive files get".
//                                 <how> is once (a 500, one time), blocked (a 403), offline or expired.
//   FAKE_GWS_SLOW='<ms>'          Waits before a row is appended, to let two sessions overlap.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const STATE = process.env.FAKE_GWS_STATE;
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const call = args.slice(0, args.findIndex((a) => a.startsWith('-')) === -1 ? undefined : args.findIndex((a) => a.startsWith('-'))).join(' ');
const params = JSON.parse(option('--params') || '{}');
const body = JSON.parse(option('--json') || '{}');

const load = () => {
  try {
    return JSON.parse(fs.readFileSync(STATE, 'utf8'));
  } catch {
    return { files: {}, sheets: {}, shares: [], next: 1 };
  }
};
let state = load();
const answer = (value) => {
  console.log(JSON.stringify(value));
  process.exit(0);
};
const save = (value) => {
  fs.writeFileSync(STATE, JSON.stringify(state));
  answer(value);
};
const refuse = (code, message, exit = 1) => {
  console.log(JSON.stringify({ error: { code, message } }));
  process.exit(exit);
};
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const newId = () => `id${state.next++}`;

const [failing, how] = (process.env.FAKE_GWS_FAIL || '').split(':');
if (failing && call.startsWith(failing)) {
  if (how === 'offline') refuse(401, 'Authentication failed: Failed to get token: client error (Connect): dns error: No such host is known. (os error 11001)', 2);
  if (how === 'expired') refuse(401, 'Authentication failed: Failed to get token: Server error: invalid_grant: Token has been expired or revoked.', 2);
  if (how === 'blocked') {
    if (body.type !== 'domain') refuse(403, 'The administrator does not allow sharing outside the organization');
  } else if (!fs.existsSync(`${STATE}.failed`)) {
    fs.writeFileSync(`${STATE}.failed`, '');
    refuse(500, 'Internal error');
  }
}

// Signed in when credentials.enc is there, as for the real gws. It holds the scopes.
const credentials = path.join(process.env.GOOGLE_WORKSPACE_CLI_CONFIG_DIR, 'credentials.enc');
const SCOPE = 'https://www.googleapis.com/auth/';
const granted = () => {
  try {
    return fs.readFileSync(credentials, 'utf8').split(',');
  } catch {
    return null;
  }
};

if (call === 'auth login') {
  const names = { sheets: 'spreadsheets', gmail: 'gmail.modify' };
  const scopes = option('--scopes') || option('-s').split(',').map((s) => SCOPE + (names[s] || s)).join(',');
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    response.statusCode = url.searchParams.get('code') ? 200 : 400;
    response.end();
    if (!url.searchParams.get('code')) return; // like the real gws, which goes on waiting
    if (url.searchParams.get('code') === '4/0Aused-code-that-fails') {
      console.log('error[auth]: OAuth flow failed: Server error: invalid_grant: Bad Request');
      process.exit(2);
    }
    fs.writeFileSync(credentials, url.searchParams.get('scope') || scopes);
    fs.writeFileSync(`${STATE}.code`, url.searchParams.get('code'));
    console.log(JSON.stringify({ status: 'success' }, null, 2));
    process.exit(0);
  });
  server.listen(0, '127.0.0.1', () => {
    const query = new URLSearchParams({ redirect_uri: `http://localhost:${server.address().port}`, scope: scopes.replaceAll(',', ' ') });
    console.log(`Open this URL in your browser to authenticate:\n\n  https://accounts.google.com/o/oauth2/auth?${query}\n`);
  });
  setTimeout(() => process.exit(1), 60000);
  return;
}
if (call === 'auth status') answer({ token_valid: !!granted(), scopes: [...(granted() || []), 'openid', `${SCOPE}userinfo.email`] });
if (!granted()) refuse(401, 'Access denied. No credentials provided. Run `gws auth login`', 2);
if (call.startsWith('sheets') && !granted().includes(`${SCOPE}spreadsheets`)) refuse(403, 'Request had insufficient authentication scopes.');

const tabAndRange = () => {
  const [, title, range] = params.range.match(/^'((?:[^']|'')*)'(?:!(.*))?$/);
  const tab = state.sheets[params.spreadsheetId].find((t) => t.title === title.replaceAll("''", "'"));
  if (!tab || tab.sheetType === 'OBJECT') refuse(400, `Unable to parse range: ${params.range}`);
  return [tab, range];
};
const column = (range) => range.charCodeAt(0) - 65;
const row = (range) => Number(range.slice(1)) - 1;

if (call.startsWith('drive +upload')) {
  const id = newId();
  state.files[id] = { id, name: args[2], mimeType: 'text/plain', parents: [option('--parent')] };
  save({ id });
}
switch (call) {
  case 'drive about get': answer({ user: { emailAddress: 'me@corp.test' } });
  case 'drive files list': {
    const name = params.q.match(/name = '((?:\\.|[^'])*)'/)?.[1].replace(/\\(.)/g, '$1');
    const parent = params.q.match(/'([^']*)' in parents/)?.[1];
    const type = params.q.match(/mimeType = '([^']*)'/)?.[1];
    answer({ files: Object.values(state.files).filter((f) => (!name || f.name === name) && (!parent || f.parents?.includes(parent)) && (!type || f.mimeType === type)) });
  }
  case 'drive files get': {
    const file = state.files[params.fileId];
    if (!file) refuse(404, 'File not found');
    if (params.alt !== 'media') answer(file);
    fs.writeFileSync(option('-o'), 'content');
    answer({});
  }
  case 'drive files export': fs.writeFileSync(option('-o'), 'content'); answer({});
  case 'drive files create': {
    const id = newId();
    state.files[id] = { id, ...body };
    if (body.mimeType.endsWith('spreadsheet')) state.sheets[id] = [{ sheetId: 0, title: 'Sheet1', rows: [] }];
    save({ id });
  }
  case 'drive files update': answer({ id: params.fileId });
  case 'drive permissions create': state.shares.push({ fileId: params.fileId, ...body }); save({ id: 'p' });
  case 'sheets spreadsheets get': {
    const tabs = state.sheets[params.spreadsheetId];
    if (!tabs) refuse(404, 'Requested entity was not found.');
    answer({ sheets: tabs.map(({ sheetId, title, sheetType }) => ({ properties: { sheetId, title, sheetType } })) });
  }
  case 'sheets spreadsheets batchUpdate': {
    const tabs = state.sheets[params.spreadsheetId];
    for (const r of body.requests) {
      if (r.updateSheetProperties?.properties.title) tabs.find((t) => t.sheetId === r.updateSheetProperties.properties.sheetId).title = r.updateSheetProperties.properties.title;
      if (r.addSheet) tabs.push({ ...r.addSheet.properties, rows: [] });
      if (r.updateCells) {
        const { range, rows } = r.updateCells;
        (tabs.find((t) => t.sheetId === range.sheetId).rows[0] ??= [])[range.startColumnIndex] = rows[0].values[0].userEnteredValue.stringValue;
      }
    }
    save({});
  }
  case 'sheets spreadsheets values get': {
    const [tab, range = ''] = tabAndRange();
    let values = tab.rows;
    if (range === '1:1') values = tab.rows.slice(0, 1);
    else if (range === 'A2:A') values = tab.rows.slice(1).map((r) => [String(r[0])]);
    else if (/^[A-Z]\d+$/.test(range)) values = [[tab.rows[row(range)]?.[column(range)] ?? '']];
    answer(values.length ? { values } : {});
  }
  case 'sheets spreadsheets values append': {
    if (process.env.FAKE_GWS_SLOW) pause(Number(process.env.FAKE_GWS_SLOW));
    state = load();
    tabAndRange()[0].rows.push(body.values[0]);
    save({});
  }
  case 'sheets spreadsheets values batchUpdate': {
    for (const { range, values } of body.data) {
      params.range = range;
      const [tab, cell] = tabAndRange();
      tab.rows[row(cell)][column(cell)] = values[0][0];
    }
    save({});
  }
  default: refuse(400, `The stand-in gws doesn't know: ${call}`);
}
