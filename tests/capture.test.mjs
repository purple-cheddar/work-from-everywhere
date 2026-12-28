import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { test } from 'node:test';
import { sandbox } from './helpers.mjs';

// A stand-in for playwright-core: pages are fetched, and a screenshot is the text of the page.
const PLAYWRIGHT = `
const fs = require('node:fs');
const page = () => {
  let text = '';
  return {
    goto: async (url) => { const r = await fetch(url); text = url + ' ' + await r.text(); return { status: () => r.status }; },
    screenshot: async ({ path }) => fs.writeFileSync(path, text),
    waitForLoadState: async () => {}, evaluate: async () => {}, waitForTimeout: async () => {},
  };
};
const context = { newPage: async () => page(), setDefaultTimeout() {}, close: async () => {} };
const engine = { launch: async () => ({ newContext: async () => context, close: async () => {} }) };
module.exports = { chromium: engine, webkit: engine, devices: {} };
`;

test('HTTP errors are reported, and a baseUrl can include a path', async (t) => {
  const server = http.createServer((request, response) => {
    response.statusCode = { '/app/cart': 200, '/app/': 200, '/app/broken': 500 }[request.url] || 404;
    response.end('page');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const box = sandbox(t);
  fs.mkdirSync(box.at('data/node_modules/playwright-core'), { recursive: true });
  fs.writeFileSync(box.at('data/node_modules/playwright-core/index.js'), PLAYWRIGHT);
  const shots = async (base, pages) => {
    const spec = { out: box.at('out'), baseUrl: `http://127.0.0.1:${server.address().port}${base}`, devices: [{ name: 'Desktop', viewport: { width: 800, height: 600 } }], pages };
    return box.runAsync('capture.mjs', ['shots', '--data', box.at('data'), '--spec-json', JSON.stringify(spec)]);
  };

  const good = await shots('/app', [{ name: 'Cart', path: '/cart' }, { name: 'Same', path: '/app/cart' }, { name: 'Home', path: '/' }, { name: 'Gone', path: '/gone', expectStatus: 404 }]);
  assert.deepEqual(good.errors, []);
  assert.equal(good.ok, true);
  const bad = await shots('/app/', [{ name: 'Broken', path: '/broken' }]);
  assert.equal(bad.ok, false);
  assert.match(bad.errors[0], /^Broken on Desktop: .*\/app\/broken answered with HTTP 500$/);
  assert.equal(bad.screenshots.length, 1);
  assert.equal((await shots('', [{ name: 'Root', path: '/app/cart' }])).ok, true);
  assert.equal((await shots('/index.html', [{ name: 'Root', path: '/app/cart' }])).ok, true);
});
