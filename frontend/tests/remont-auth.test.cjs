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
// hostname 'www.remontindia.com' = live site (same-origin API → cookie mode); 'localhost' = dev
// (API on :3001 → refresh token in the body, as before). Timers are queued, run by flush().
function load(initial, server, hostname = 'www.remontindia.com') {
  const localStorage = store(initial);
  const calls = [];
  const timers = [];
  const fetch = async (url, opts = {}) => {
    calls.push({
      url, auth: opts.headers && (opts.headers.Authorization || opts.headers.authorization), body: opts.body,
      mode: opts.headers && opts.headers['X-Remont-Session'], keepalive: opts.keepalive,
    });
    return server(url, opts, calls);
  };
  const window = { location: { hostname, replace() {} } };
  const setTimeout = (fn) => { timers.push(fn); };
  vm.runInNewContext(SRC, { window, localStorage, fetch, setTimeout, Headers: undefined, Promise, JSON, Object, Error, Array });
  const flush = async () => { while (timers.length) timers.shift()(); for (let i = 0; i < 10; i++) await Promise.resolve(); };
  return { auth: window.RemontAuth, partner: window.RemontPartnerAuth, localStorage, calls, flush, window };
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

// ── Stage (b): refresh token in the httpOnly cookie ──

test('cookie mode: login asks for the cookie and keeps no refresh token in localStorage', async () => {
  const { auth, localStorage, calls } = load({}, () => json(200, { data: { accessToken: 'A1', user: { id: 'u1' } } }));
  await auth.verifyOtp('+919425442156', '123456');
  assert.equal(calls[0].mode, 'cookie');
  assert.equal(localStorage.getItem('remont_access_token'), 'A1');
  assert.equal(localStorage.getItem('remont_refresh_token'), null);
});

test('cookie mode: refresh with no local token sends an empty body (the browser adds the cookie)', async () => {
  const { auth, calls } = load({ remont_access_token: 'A1' }, (url, opts) =>
    url.endsWith('/auth/refresh') ? json(200, { data: { accessToken: 'A2' } })
      : opts.headers.Authorization === 'Bearer A2' ? json(200, {}) : json(401, {}));
  const res = await auth.authFetch('/x', { headers: { Authorization: 'Bearer A1' } });
  assert.equal(res.status, 200);
  const r = calls.find((c) => c.url.endsWith('/auth/refresh'));
  assert.equal(r.body, '{}');
  assert.equal(r.mode, 'cookie');
  assert.equal(auth.getToken(), 'A2');
});

test('existing visitor: the localStorage refresh token is moved into the cookie once, in the background', async () => {
  const ctx = load(SESSION, (url) => json(200, { data: { accessToken: 'A2' } }));
  assert.equal(ctx.calls.length, 0); // nothing before the page finishes loading
  await ctx.flush();
  assert.equal(ctx.calls.length, 1);
  assert.equal(ctx.calls[0].body, JSON.stringify({ refreshToken: 'R1' }));
  assert.equal(ctx.calls[0].mode, 'cookie');
  assert.equal(ctx.localStorage.getItem('remont_refresh_token'), null);
  assert.equal(ctx.auth.getToken(), 'A2');
  assert.equal(ctx.localStorage.getItem('remont_user'), '{"id":"u1"}');
});

test('existing visitor offline during the move: nothing lost, tried again next visit', async () => {
  const ctx = load(SESSION, () => { throw new TypeError('offline'); });
  await ctx.flush();
  assert.equal(ctx.localStorage.getItem('remont_refresh_token'), 'R1');
  assert.equal(ctx.auth.getToken(), 'A1');
});

test('cookie-mode logout tells the server even with no local token, and survives navigation', async () => {
  const { auth, calls } = load({ remont_access_token: 'A1' }, () => json(200, {}));
  await auth.revokeOnServer();
  assert.equal(calls[0].url, '/api/v1/auth/logout');
  assert.equal(calls[0].mode, 'cookie');
  assert.equal(calls[0].keepalive, true);
  assert.equal(auth.canRefresh(), true);
});

test('local dev (API on another origin): body-token flow unchanged, no cookie header, no background move', async () => {
  const ctx = load(SESSION, (url) => json(200, { data: { accessToken: 'A2', refreshToken: 'R2' } }), 'localhost');
  await ctx.flush();
  assert.equal(ctx.calls.length, 0);
  await ctx.auth.refresh();
  assert.equal(ctx.calls[0].mode, undefined);
  assert.equal(ctx.calls[0].body, JSON.stringify({ refreshToken: 'R1' }));
  assert.equal(ctx.auth.getRefreshToken(), 'R2');
  const none = load({ remont_access_token: 'A1' }, () => json(200, {}), 'localhost');
  await assert.rejects(none.auth.refresh(), /No refresh token/);
  assert.equal(none.auth.canRefresh(), false);
});

// ── Stage (c): the home-page partner widget has its own session (pr_* keys, partner cookie) ──

test('partner login uses the partner cookie and pr_* keys; the customer session is untouched', async () => {
  const ctx = load({ remont_access_token: 'C1', remont_user: '{"id":"c"}' },
    () => json(200, { data: { accessToken: 'P1', user: { id: 'p', role: 'SERVICE_VENDOR' } } }));
  await ctx.partner.verifyOtp('+919425442156', '123456', { role: 'SERVICE_VENDOR' });
  assert.equal(ctx.calls[0].mode, 'partner-cookie');
  assert.equal(ctx.localStorage.getItem('pr_token'), 'P1');
  assert.equal(ctx.localStorage.getItem('remont_access_token'), 'C1');
  assert.equal(ctx.partner.getToken(), 'P1');
  assert.equal(ctx.auth.getToken(), 'C1');
});

test('partner 401 → partner refresh (partner cookie) → replay; customer token never used', async () => {
  const ctx = load({ pr_token: 'P1', remont_access_token: 'C1' }, (url, opts) => {
    if (url.endsWith('/auth/refresh')) return json(200, { data: { accessToken: 'P2' } });
    return opts.headers.Authorization === 'Bearer P2' ? json(200, {}) : json(401, {});
  });
  const res = await ctx.partner.authFetch('/api/v1/vendors/service/me', { headers: { Authorization: 'Bearer P1' } });
  assert.equal(res.status, 200);
  assert.equal(ctx.calls[1].mode, 'partner-cookie');
  assert.equal(ctx.partner.getToken(), 'P2');
  assert.equal(ctx.auth.getToken(), 'C1');
});

test('partner offline during refresh → partner stays signed in; refused → only the partner is signed out', async () => {
  const off = load({ pr_token: 'P1' }, (url) => { if (url.endsWith('/auth/refresh')) throw new TypeError('offline'); return json(401, {}); });
  await off.partner.authFetch('/x', { headers: { Authorization: 'Bearer P1' } });
  assert.equal(off.partner.getToken(), 'P1');

  const no = load({ pr_token: 'P1', remont_access_token: 'C1' }, () => json(401, {}));
  await no.partner.authFetch('/x', { headers: { Authorization: 'Bearer P1' } });
  assert.equal(no.partner.getToken(), null);
  assert.equal(no.auth.getToken(), 'C1');
});

test('partner logout does not navigate away and does not touch the customer session', async () => {
  let navigated = false;
  const ctx = load({ pr_token: 'P1', remont_access_token: 'C1' }, () => json(200, {}));
  ctx.window.location.replace = () => { navigated = true; };
  ctx.partner.logout();
  assert.equal(navigated, false);
  assert.equal(ctx.partner.getToken(), null);
  assert.equal(ctx.auth.getToken(), 'C1');
  assert.equal(ctx.calls[0].mode, 'partner-cookie');
});
