// Run: node --test frontend/tests/remont-auth.test.cjs   (Node 18+, no dependencies). Not published: Vercel serves public/ only.
// Loads shared/remont-auth.js in a sandbox with a fake localStorage and fetch, and checks the
// silent-renewal rules: renew on 401, one refresh for parallel 401s, sign out only when the
// server rejects the refresh, never on a network failure, and the legacy key migration.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'shared', 'remont-auth.js'), 'utf8');

function store(initial) {
  const m = new Map(Object.entries(initial || {}));
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    dump: () => Object.fromEntries(m),
  };
}
const json = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });

// `server(url, opts)` returns a response object or throws (network failure).
function load(initial, server) {
  const localStorage = store(initial);
  const calls = [];
  const fetch = async (url, opts = {}) => {
    calls.push({ url, auth: opts.headers && (opts.headers.Authorization || opts.headers.authorization), body: opts.body });
    return server(url, opts, calls);
  };
  const window = { location: { hostname: 'www.remontindia.com', replace() {} } };
  vm.runInNewContext(SRC, { window, localStorage, fetch, Headers: undefined, Promise, JSON, Object, Error, Array });
  return { auth: window.RemontAuth, localStorage, calls };
}
const SESSION = { remont_access_token: 'A1', remont_refresh_token: 'R1', remont_user: '{"id":"u1"}' };
const rotate = (url, opts) => {
  if (url.endsWith('/auth/refresh')) return json(200, { data: { accessToken: 'A2', refreshToken: 'R2' } });
  return opts.headers.Authorization === 'Bearer A2' ? json(200, { data: 'ok' }) : json(401, { message: 'Unauthorized' });
};

test('legacy remont_token moves into the canonical key once, without signing anyone out', () => {
  const { auth, localStorage } = load({ remont_token: 'OLD' }, () => json(200, {}));
  assert.equal(auth.getToken(), 'OLD');
  assert.equal(localStorage.getItem('remont_token'), null);
});

test('legacy key never overwrites a newer canonical token', () => {
  const { auth, localStorage } = load({ remont_token: 'OLD', remont_access_token: 'NEW' }, () => json(200, {}));
  assert.equal(auth.getToken(), 'NEW');
  assert.equal(localStorage.getItem('remont_token'), null);
});

test('401 → silent refresh → the same request is replayed with the new token', async () => {
  const { auth, calls } = load(SESSION, rotate);
  const res = await auth.authFetch('/api/v1/wallet/balance', { headers: { Authorization: 'Bearer A1' } });
  assert.equal(res.status, 200);
  assert.deepEqual(calls.map((c) => [c.url, c.auth]), [
    ['/api/v1/wallet/balance', 'Bearer A1'],
    ['/api/v1/auth/refresh', undefined],
    ['/api/v1/wallet/balance', 'Bearer A2'],
  ]);
  assert.equal(auth.getToken(), 'A2');
  assert.equal(auth.getRefreshToken(), 'R2');
});

test('parallel 401s share one refresh (the single-use refresh token is spent once)', async () => {
  const { auth, calls } = load(SESSION, rotate);
  const h = { headers: { Authorization: 'Bearer A1' } };
  const all = await Promise.all([auth.authFetch('/a', h), auth.authFetch('/b', h), auth.authFetch('/c', h)]);
  assert.deepEqual(all.map((r) => r.status), [200, 200, 200]);
  assert.equal(calls.filter((c) => c.url.endsWith('/auth/refresh')).length, 1);
});

test('no internet during refresh → still signed in, original 401 returned', async () => {
  const { auth, localStorage } = load(SESSION, (url) => {
    if (url.endsWith('/auth/refresh')) throw new TypeError('Failed to fetch');
    return json(401, {});
  });
  const res = await auth.authFetch('/x', { headers: { Authorization: 'Bearer A1' } });
  assert.equal(res.status, 401);
  assert.equal(localStorage.getItem('remont_access_token'), 'A1');
  assert.equal(localStorage.getItem('remont_refresh_token'), 'R1');
  assert.equal(localStorage.getItem('remont_user'), '{"id":"u1"}');
});

test('server error (5xx) during refresh → still signed in', async () => {
  const { auth } = load(SESSION, (url) => (url.endsWith('/auth/refresh') ? json(503, {}) : json(401, {})));
  await auth.authFetch('/x', { headers: { Authorization: 'Bearer A1' } });
  assert.equal(auth.getToken(), 'A1');
});

test('refresh rejected by the server (401) → signed out', async () => {
  const { auth, localStorage } = load(SESSION, () => json(401, { message: 'Invalid refresh token' }));
  const res = await auth.authFetch('/x', { headers: { Authorization: 'Bearer A1' } });
  assert.equal(res.status, 401);
  assert.equal(localStorage.getItem('remont_access_token'), null);
  assert.equal(localStorage.getItem('remont_refresh_token'), null);
  assert.equal(localStorage.getItem('remont_user'), null);
});

test('another tab already rotated the tokens → retry with them, no refresh, no sign-out', async () => {
  const ctx = load(SESSION, (url, opts) => {
    if (url.endsWith('/auth/refresh')) throw new Error('must not refresh');
    return opts.headers.Authorization === 'Bearer A2' ? json(200, {}) : json(401, {});
  });
  ctx.localStorage.setItem('remont_access_token', 'A2'); // the other tab's rotation
  ctx.localStorage.setItem('remont_refresh_token', 'R2');
  const res = await ctx.auth.authFetch('/x', { headers: { Authorization: 'Bearer A1' } });
  assert.equal(res.status, 200);
});

test('a call sent without a bearer header is never given one, and a 401 there does not refresh', async () => {
  const { auth, calls } = load(SESSION, () => json(401, {}));
  const res = await auth.authFetch('/api/v1/master-orders/public/checkout', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  assert.equal(res.status, 401);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].auth, undefined);
});

test('apiFetch: refresh rejected → "Session expired"; no internet → error but still signed in', async () => {
  const a = load(SESSION, () => json(401, {}));
  await assert.rejects(a.auth.apiFetch('/users/me'), /Session expired/);
  assert.equal(a.auth.getToken(), null);

  const b = load(SESSION, (url) => { if (url.endsWith('/auth/refresh')) throw new TypeError('offline'); return json(401, {}); });
  await assert.rejects(b.auth.apiFetch('/users/me'));
  assert.equal(b.auth.getToken(), 'A1');
});
