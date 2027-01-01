'use strict';
// Smoke test against a fake Meta server (no real Meta calls).
const http = require('http');
const assert = require('assert');

const seen = [];
let notices = [];
let createError = false;
const ADS_TOKEN = 'EAABtesttoken1234567890abcdef';
const CONNECT_TOKEN = 'EAAGconnectpage1234567890abcdef'; // another app's token
let goodToken = ADS_TOKEN;
let adsManagerHasToken = true;

const mock = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('latin1');
    if (req.method === 'GET' && req.url.startsWith('/v25.0/')) {
      const u = new URL(req.url, 'http://x');
      res.writeHead(200, { 'content-type': 'application/json' });
      // The token only works together with the session cookies.
      if (!/xs=GOOD/.test(req.headers.cookie || '') || u.searchParams.get('access_token') !== goodToken) {
        return res.end(JSON.stringify({ error: { code: 1, message: 'Invalid request.' } }));
      }
      if (u.pathname.endsWith('/me/adaccounts')) {
        return res.end(JSON.stringify({ data: [
          { name: 'Acc One', account_id: '111111111', currency: 'EGP', account_status: 1 },
          { name: 'Disabled', account_id: '222222222', currency: 'USD', account_status: 2 },
          { account_id: '333333333', account_status: 1 },
        ] }));
      }
      if (u.pathname.endsWith('/me/accounts')) return res.end(JSON.stringify({ data: [{ name: 'My Page', id: '777777' }] }));
    }
    if (req.method === 'GET') {
      if (!/xs=GOOD/.test(req.headers.cookie || '')) { res.writeHead(302, { location: '/login/?next=1' }); return res.end(); }
      res.writeHead(200, { 'content-type': 'text/html' });
      const page = token => '<html>["DTSGInitialData",[],{"token":"NAabc:123"}] ["LSD",[],{"token":"lsdTok"}] "USER_ID":"1000111" '
        + (token ? `window.adAccountTokens={"x":"${token}"};` : '') + '</html>';
      if (!req.url.startsWith('/adsmanager/')) return res.end(page(CONNECT_TOKEN));
      // Ads Manager answers the bare URL with a script redirect, not a 30x.
      if (!req.url.includes('?act=')) {
        return res.end(`<script>window.location.replace("http:\\/\\/${req.headers.host}\\/adsmanager\\/manage\\/campaigns?act=111111111")</script>`);
      }
      return res.end(page(adsManagerHasToken ? ADS_TOKEN : null));
    }
    const m = body.match(/fb_api_req_friendly_name(?:"\r\n\r\n|=)([A-Za-z]+)/);
    const name = m && m[1];
    seen.push(name);
    const send = o => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('for (;;);' + JSON.stringify(o)); };
    switch (name) {
      case 'LWIBizWebProductPickerViewQuery':
        return send({ data: { lwi: { eligible_product_data: { product_data: [{ product: 'BOOSTED_POST', target_id: 'T99' }] } } } });
      case 'LWICometAdAccountUploadImageMutation':
        return send({ data: { ad_account_upload_image: { image: { image_hash: 'hash' + seen.length } } } });
      case 'LWICometValidationNoticesProviderQuery':
        return send({ data: { lwi: { validate_spec: notices } } });
      case 'LWICometCreateBoostedComponentMutation':
        if (createError) return send({ error: 1357004, errorSummary: 'Something went wrong' });
        return send({ data: { create_boosted_component: { id: 'CAMP1', spec: { boosting_status: 'CREATING' } } } });
      case 'LWICometPostAdCreationConfirmationDialogOptimizedQuery':
        return send({ data: { payment_account: { ad_account: { id: '1' } } } });
      default:
        return send({ errors: [{ message: 'unknown ' + name }] });
    }
  });
});

function png(w, h) {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8); b.write('IHDR', 12); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20);
  return b;
}

(async () => {
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  process.env.FB_BASE = `http://127.0.0.1:${mock.address().port}`;
  process.env.FB_ADSMANAGER_BASE = process.env.FB_BASE;
  process.env.FB_GRAPH_BASE = process.env.FB_BASE;
  process.env.APP_PASSWORD = 'pw-test';
  const app = require('../server');
  const srv = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  let cookie = '';
  const call = async (path, opt = {}) => {
    const res = await fetch(base + path, { ...opt, headers: { ...(opt.headers || {}), cookie } });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    return res;
  };
  const jpost = (p, o) => call(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(o) });
  const params = { act: '123456789', page: '555555', goal: '1', country: 'EG', gender: '0', ageMin: 18, ageMax: 65,
    budget: '3', currency: 'USD', days: 4, msg: 'hello', startDelayMin: 60 };
  const boost = async (p, n = 1) => {
    const fd = new FormData();
    fd.append('params', JSON.stringify(p));
    for (let i = 0; i < n; i++) fd.append('images', new Blob([png(300, 200)], { type: 'image/png' }), `a${i}.png`);
    const res = await call('/api/boost', { method: 'POST', body: fd });
    const text = await res.text();
    if (!(res.headers.get('content-type') || '').includes('ndjson')) return { status: res.status, json: JSON.parse(text) };
    const lines = text.trim().split('\n').map(l => JSON.parse(l));
    return { status: res.status, lines, done: lines.find(l => l.t === 'done') };
  };

  // auth
  assert.strictEqual((await call('/api/connect', { method: 'POST' })).status, 401);
  assert.strictEqual((await jpost('/api/login', { password: 'nope' })).status, 401);
  assert.strictEqual((await jpost('/api/login', { password: 'pw-test' })).status, 200);

  // connect: bad cookies / expired session / good
  assert.strictEqual((await jpost('/api/connect', { cookies: 'foo=bar' })).status, 400);
  let r = await jpost('/api/connect', { cookies: 'c_user=1000111; xs=BAD' });
  assert.strictEqual(r.status, 400); console.log('expired session ->', (await r.json()).error);
  r = await jpost('/api/connect', { cookies: 'c_user=1000111; xs=GOOD' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await r.json()).uid, '1000111');

  // assets: dropdown data (active ad accounts + pages) via the extracted token
  r = await call('/api/assets');
  assert.strictEqual(r.status, 200);
  const assets = await r.json();
  assert.deepStrictEqual(assets.adAccounts.map(a => a.id), ['111111111', '333333333']);
  assert.strictEqual(assets.adAccounts[0].currency, 'EGP');
  assert.strictEqual(assets.adAccounts[1].name, 'Ad Account');
  assert.strictEqual(assets.skippedAccounts, 1);
  assert.deepStrictEqual(assets.pages, [{ id: '777777', name: 'My Page' }]);
  console.log('assets ->', assets.adAccounts.length, 'accounts,', assets.pages.length, 'pages');

  // no token in Ads Manager -> the connect page's token is still tried
  adsManagerHasToken = false; goodToken = CONNECT_TOKEN;
  assert.strictEqual((await call('/api/assets?refresh=1')).status, 200);
  // a refusal reaches the UI with Meta's error code
  goodToken = 'none';
  r = await call('/api/assets?refresh=1');
  assert.strictEqual(r.status, 400);
  assert.strictEqual((await r.json()).error, 'Invalid request. (code 1)');
  adsManagerHasToken = true; goodToken = ADS_TOKEN;

  // bad input
  let b = await boost({ ...params, budget: '0' });
  assert.strictEqual(b.status, 400);

  // success, single image
  seen.length = 0;
  b = await boost(params);
  assert.ok(b.done.ok, JSON.stringify(b.done));
  assert.strictEqual(b.done.campaignId, 'CAMP1');
  console.log('flow ->', seen.join(' > '));
  assert.deepStrictEqual(seen, ['LWIBizWebProductPickerViewQuery', 'LWICometAdAccountUploadImageMutation',
    'LWICometValidationNoticesProviderQuery', 'LWICometCreateBoostedComponentMutation',
    'LWICometPostAdCreationConfirmationDialogOptimizedQuery']);

  // carousel
  seen.length = 0;
  b = await boost(params, 3);
  assert.ok(b.done.ok);
  assert.strictEqual(seen.filter(x => x === 'LWICometAdAccountUploadImageMutation').length, 3);

  // notices block unless ignored
  notices = [{ message: 'Policy warning' }];
  seen.length = 0;
  b = await boost(params);
  assert.ok(!b.done.ok && b.done.canIgnore);
  assert.ok(!seen.includes('LWICometCreateBoostedComponentMutation'), 'must not create when blocked');
  b = await boost({ ...params, ignoreNotices: true });
  assert.ok(b.done.ok);
  notices = [];

  // Meta-level error object
  createError = true;
  b = await boost(params);
  assert.ok(!b.done.ok); console.log('error ->', b.done.error);
  createError = false;

  // non-image rejected
  const fd = new FormData(); fd.append('params', JSON.stringify(params));
  fd.append('images', new Blob(['not an image'], { type: 'image/png' }), 'x.png');
  assert.strictEqual((await call('/api/boost', { method: 'POST', body: fd })).status, 400);

  // cross-origin POST rejected
  const x = await fetch(base + '/api/disconnect', { method: 'POST', headers: { origin: 'https://evil.example', cookie } });
  assert.strictEqual(x.status, 403);

  console.log('ALL OK');
  srv.close(); mock.close(); process.exit(0);
})().catch(e => { console.error('FAIL', e); process.exit(1); });
