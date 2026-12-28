// Whether Google Drive and Sheets work with the current gws sign-in, and what that sign-in allows.
// Shared by the setup check and the sign-in.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { modifiedAt, readJson, writeJson } from './files.mjs';
import { gwsConfigDir, offline, runGws } from './gws.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..').replace(/\\/g, '/');
export const SIGN_IN_GUIDE = `${ROOT}/skills/task-setup/google-sign-in.md`;
export const SIGN_IN = 'Sign the user in as the "Google sign-in" section of the work-from-everywhere skill describes (it works from a phone too)';

export const pass = (id, detail) => ({ id, ok: true, detail });
export const fail = (id, detail, who, fix) => ({ id, ok: false, detail, who, fix });
const params = (p) => ['--params', JSON.stringify(p)];

export function signInExpired() {
  return fail('google-sign-in', 'The Google sign-in has expired or is missing', 'user',
    `${SIGN_IN}. Many company accounts must sign in again every 16 hours. Details: step 2 of ${SIGN_IN_GUIDE}`);
}

// A cheap authenticated call. gws exits 2 when the sign-in is missing, expired or revoked.
export function driveSignIn() {
  const r = runGws(['drive', 'about', 'get', ...params({ fields: 'user(emailAddress)' })]);
  if (r.missing) return { missing: true };
  if (r.status === 0) return pass('google-sign-in', r.json?.user?.emailAddress || 'signed in');
  return problem(r, 'Google Drive API');
}

// Reading a spreadsheet that doesn't exist answers 404 only when the sign-in has the Sheets scope
// and the Sheets API is enabled for the gws project.
export function sheetsAccess() {
  const r = runGws(['sheets', 'spreadsheets', 'get', ...params({ spreadsheetId: 'work-from-everywhere-setup-check', fields: 'spreadsheetId' })]);
  if (r.status === 0 || r.json?.error?.code === 404) return pass('google-sheets', 'Sheets API reachable');
  return problem(r, 'Google Sheets API');
}

// The first thing that doesn't work, or the passing Drive check, whose detail is the account.
export function googleAccess() {
  const drive = driveSignIn();
  if (!drive.ok) return drive;
  const sheets = sheetsAccess();
  return sheets.ok ? drive : sheets;
}

function problem(r, api) {
  const error = r.json?.error || {};
  const message = error.message || r.stderr || r.text || `exit code ${r.status}`;
  // gws also exits 2 when it can't reach Google to renew the sign-in, so this comes first.
  if (offline(r)) return fail('google-connection', `Couldn't reach Google: ${message}`, 'user', 'Check the internet connection, then check again.');
  if (r.status === 2) return signInExpired();
  if (error.code === 403 && /scope/i.test(message)) {
    return fail('google-scopes', `The sign-in doesn't allow the ${api}: ${message}`, 'user',
      `${SIGN_IN}, and ask the user to allow Drive and Sheets access on the consent screen.`);
  }
  if (error.code === 403 && /has not been used|is disabled|SERVICE_DISABLED|accessNotConfigured/i.test(message)) {
    return fail('google-apis', `The ${api} isn't enabled for the gws Google Cloud project`, 'user',
      `Enable the ${api} in that project (the link in this error opens it), wait a minute, then check again: ${message}`);
  }
  return fail('google-connection', `Couldn't reach Google: ${message}`, 'user', 'Check the internet connection, then check again.');
}

// ---------- what the sign-in allows ----------

// Changes whenever someone signs in, through the plugin or with `gws auth login` in a terminal.
export const signInStamp = () => modifiedAt(path.join(gwsConfigDir(), 'credentials.enc'));

const accessFile = (data) => path.join(data, 'signin', 'access.json');
const SCOPE = 'https://www.googleapis.com/auth/';
const NEEDED = [`${SCOPE}drive`, `${SCOPE}spreadsheets`];

// Notes what the current sign-in allows, so that the next one can ask for the same. Google only
// tells while the sign-in is valid. It takes a few seconds, so it runs once per sign-in.
export function rememberAccess(data) {
  const stamp = signInStamp();
  if (stamp === null || readJson(accessFile(data))?.stamp === stamp) return;
  const { scopes, token_valid: valid } = runGws(['auth', 'status']).json || {};
  if (!valid || !Array.isArray(scopes)) return;
  // gws adds the profile scopes to every sign-in by itself.
  const granted = scopes.filter((s) => (s.startsWith(SCOPE) && !s.includes('/userinfo.')) || s === 'https://mail.google.com/');
  writeJson(accessFile(data), { stamp, scopes: granted });
}

// The scopes the last sign-in had, plus Drive and Sheets. Null when that isn't known.
export function rememberedAccess(data) {
  const scopes = readJson(accessFile(data))?.scopes;
  return scopes?.length ? [...new Set([...NEEDED, ...scopes])] : null;
}

export const shortScope = (scope) => scope.replace(SCOPE, '');
