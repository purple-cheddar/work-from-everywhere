import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sandbox } from './helpers.mjs';

const GOOGLE = 'application/vnd.google-apps.';
const file = (id, name, type, parent, more) => ({ id, name, mimeType: type.includes('/') ? type : GOOGLE + type, parents: [parent], ...more });
const fetchFolder = (box, extra) => box.run('context.mjs', ['fetch', '--data', box.at('data'), '--link', 'https://drive.google.com/drive/folders/FOLDERFOLDER1'], extra);

function withFolder(t) {
  const box = sandbox(t);
  const files = [
    file('FOLDERFOLDER1', 'Docs', 'folder', 'root'),
    file('SHEETSHEET1', 'Spec', 'spreadsheet', 'FOLDERFOLDER1'),
    file('SHORTCUT1', 'Brief (link)', 'shortcut', 'FOLDERFOLDER1', { shortcutDetails: { targetId: 'DOCDOCDOC1' } }),
    file('SHORTCUT2', 'Lost', 'shortcut', 'FOLDERFOLDER1', { shortcutDetails: { targetId: 'MISSING' } }),
    file('SHORTCUT3', 'Assets (link)', 'shortcut', 'FOLDERFOLDER1', { shortcutDetails: { targetId: 'FOLDERFOLDER2' } }),
    file('DOCDOCDOC1', 'Brief', 'document', 'elsewhere'),
    file('FOLDERFOLDER2', 'Assets', 'folder', 'elsewhere'),
    file('LOGO1', 'logo.png', 'image/png', 'FOLDERFOLDER2'),
  ];
  box.setState((s) => {
    for (const f of files) s.files[f.id] = f;
    s.sheets.SHEETSHEET1 = [
      { sheetId: 1, title: 'Scope', sheetType: 'GRID', rows: [['a', 'b,c']] },
      { sheetId: 2, title: 'Chart1', sheetType: 'OBJECT', rows: [] },
      { sheetId: 3, title: 'Needs', sheetType: 'GRID', rows: [['must']] },
    ];
  });
  return box;
}

test('a chart tab is skipped, and shortcuts are followed', (t) => {
  const result = fetchFolder(withFolder(t));
  assert.equal(result.ok, true);
  assert.deepEqual(result.files.map((f) => f.name).sort(), ['Assets/logo.png', 'Brief.md', 'Spec - Needs.csv', 'Spec - Scope.csv']);
  assert.deepEqual(result.skipped.map((s) => s.name).sort(), ['Lost', 'Spec - Chart1']);
});

test('no internet and other links are told apart', (t) => {
  const box = withFolder(t);
  assert.equal(fetchFolder(box, { FAKE_GWS_FAIL: 'drive files list:offline' }).code, 'offline');
  assert.equal(fetchFolder(box, { FAKE_GWS_FAIL: 'drive files list:expired' }).code, 'auth');
  assert.equal(box.run('context.mjs', ['fetch', '--data', box.at('data'), '--link', 'https://github.com/x/y/issues/1']).code, 'bad-link');
});
