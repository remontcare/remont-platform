/* Remont — Shared Auth Client
 * One OTP-based login flow, one token/session model, used by every portal
 * (customer site, vendor.html, seller.html, admin, delivery, corporate, crm).
 * Replaces the old per-portal localStorage keys (remont_token, remont_admin_token,
 * vendorAccessToken/vendorRefreshToken, sellerAccessToken).
 *
 * Two independent sessions are built from the same code (createSession):
 *   RemontAuth        — customer site and every portal (remont_* keys, cookie remont_rt)
 *   RemontPartnerAuth — the mobile partner widget on the home page (pr_* keys, cookie remont_prt),
 *                       so a partner signing in there never replaces the customer's session.
 */
(function (global) {
  var API_BASE = window.location.hostname === 'localhost' ? 'http://localhost:3001' : '';
  // Same-origin API (the live site, via the Vercel /api rewrite): the refresh token lives in an
  // httpOnly cookie the server sets, never in localStorage. Local dev (API on :3001, another
  // origin) keeps the old body-token flow.
  var COOKIE_MODE = API_BASE === '';

  var PORTAL_BY_ROLE = {
    CUSTOMER: '/',
    SERVICE_VENDOR: '/vendor.html',
    PRODUCT_VENDOR: '/seller.html',
    DELIVERY_PARTNER: '/delivery.html',
    CORPORATE_USER: '/corporate.html',
    CRM_AGENT: '/crm.html',
    ADMIN: '/admin/dashboard.html',
    SUPER_ADMIN: '/admin/dashboard.html',
  };

  // (The body below is not re-indented, to keep this change's diff readable.)
  function createSession(cfg) {
  var KEY_ACCESS = cfg.keys.access;
  var KEY_REFRESH = cfg.keys.refresh;
  var KEY_USER = cfg.keys.user;
  var SESSION_HEADERS = COOKIE_MODE
    ? { 'Content-Type': 'application/json', 'X-Remont-Session': cfg.cookieMode }
    : { 'Content-Type': 'application/json' };
  var notifications = cfg.notifications ? global.RemontNotifications : null;

  // One-time move of the pre-RemontAuth key: a visitor who signed in before it existed keeps their
  // session (copied into the canonical key) instead of being signed out; the old key is then gone.
  if (cfg.legacyKey) try {
    var legacyToken = localStorage.getItem(cfg.legacyKey);
    if (legacyToken) {
      if (!localStorage.getItem(KEY_ACCESS)) localStorage.setItem(KEY_ACCESS, legacyToken);
      localStorage.removeItem(cfg.legacyKey);
    }
  } catch (e) { /* storage blocked: nothing to migrate */ }

  function getToken() { return localStorage.getItem(KEY_ACCESS); }
  function getRefreshToken() { return localStorage.getItem(KEY_REFRESH); }
  function getUser() {
    try { return JSON.parse(localStorage.getItem(KEY_USER) || 'null'); } catch (e) { return null; }
  }
  function isLoggedIn() { return !!getToken(); }

  function storeSession(data) {
    if (data.accessToken) localStorage.setItem(KEY_ACCESS, data.accessToken);
    if (data.refreshToken) localStorage.setItem(KEY_REFRESH, data.refreshToken);
    else if (COOKIE_MODE && data.accessToken) localStorage.removeItem(KEY_REFRESH); // now in the cookie
    if (data.user) localStorage.setItem(KEY_USER, JSON.stringify(data.user));
    // Optional — only present on portals that also load remont-notifications.js.
    // Kept as a runtime existence check (not an import) so this file stays
    // independent of the notification engine, same as every other module boundary.
    if (data.accessToken && notifications) notifications.onLogin(data.accessToken);
  }

  function clearSession() {
    localStorage.removeItem(KEY_ACCESS);
    localStorage.removeItem(KEY_REFRESH);
    localStorage.removeItem(KEY_USER);
  }

  function unwrap(res) {
    return res.json().then(function (d) {
      if (!res.ok) {
        var msg = (d && d.message) ? (Array.isArray(d.message) ? d.message.join(', ') : d.message) : ('HTTP ' + res.status);
        var err = new Error(msg);
        err.status = res.status;
        throw err;
      }
      return d.data !== undefined ? d.data : d;
    });
  }

  function sendOtp(phone, role) {
    return fetch(API_BASE + '/api/v1/auth/send-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: phone, role: role || undefined, platform: 'WEB' }),
    }).then(unwrap);
  }

  function verifyOtp(phone, otp, extra) {
    var body = Object.assign({ phone: phone, otp: otp, platform: 'WEB' }, extra || {});
    return fetch(API_BASE + '/api/v1/auth/verify-otp', {
      method: 'POST',
      headers: SESSION_HEADERS,
      body: JSON.stringify(body),
    }).then(unwrap).then(function (data) {
      storeSession(data);
      return data;
    });
  }

  // Cookie mode: the browser sends the cookie by itself. A visitor who signed in before the
  // cookie existed still has the token in localStorage: it is sent once in the body, the server
  // answers with the cookie, and the localStorage copy is removed (no forced logout).
  function refresh() {
    var rt = getRefreshToken();
    if (!rt && !COOKIE_MODE) return Promise.reject(new Error('No refresh token'));
    return fetch(API_BASE + '/api/v1/auth/refresh', {
      method: 'POST',
      headers: SESSION_HEADERS,
      body: JSON.stringify(rt ? { refreshToken: rt } : {}),
    }).then(unwrap).then(function (data) {
      storeSession(data);
      return data;
    });
  }

  // Ends this device's session on the server (cookie and/or legacy body token) and clears the
  // cookie. keepalive: the request survives the page navigating away right after.
  function revokeOnServer() {
    var rt = getRefreshToken();
    if (!rt && !COOKIE_MODE) return Promise.resolve();
    return fetch(API_BASE + '/api/v1/auth/logout', {
      method: 'POST',
      headers: SESSION_HEADERS,
      body: JSON.stringify(rt ? { refreshToken: rt } : {}),
      keepalive: true,
    }).catch(function () {});
  }

  function logout() {
    revokeOnServer();
    if (notifications) notifications.onLogout();
    clearSession();
    if (cfg.afterLogout) window.location.replace(cfg.afterLogout);
  }

  /** Whether a 401 is worth a refresh attempt (portals that keep their own API helper use this). */
  function canRefresh() { return COOKIE_MODE ? !!(getToken() || getRefreshToken()) : !!getRefreshToken(); }

  function logoutAllDevices() {
    var token = getToken();
    var req = token
      ? fetch(API_BASE + '/api/v1/auth/logout-all', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + token },
      }).catch(function () {})
      : Promise.resolve();
    return req.then(function () {
      if (notifications) notifications.onLogout();
      clearSession();
      if (cfg.afterLogout) window.location.replace(cfg.afterLogout);
    });
  }

  // ── Silent session renewal ──────────────────────────────────────────────────────────────
  // One refresh at a time per page: parallel 401s wait for the same rotation instead of each
  // spending the (single-use) refresh token.
  var refreshing = null;
  function refreshOnce() {
    if (!refreshing) {
      refreshing = refresh().then(
        function (d) { refreshing = null; return d; },
        function (e) { refreshing = null; throw e; }
      );
    }
    return refreshing;
  }

  // The session is over only when the server says so (401/403 from /auth/refresh) or there is
  // no refresh token at all. No internet, a timeout or a 5xx keeps the user signed in.
  function isDefiniteRejection(err) {
    return !!err && (err.status === 401 || err.status === 403 || err.message === 'No refresh token');
  }

  // Called after a request sent with `usedToken` came back 401. Resolves to a fresh access token
  // to retry with, or null (no retry). Signs the user out only on a definite rejection, and not
  // when another tab or request has already rotated the tokens in the meantime.
  function renewAfter401(usedToken) {
    var current = getToken();
    if (current && current !== usedToken) return Promise.resolve(current);
    var rtBefore = getRefreshToken();
    return refreshOnce().then(
      function () { return getToken(); },
      function (err) {
        var latest = getToken();
        if (latest && latest !== usedToken) return latest;
        if (isDefiniteRejection(err) && getRefreshToken() === rtBefore) clearSession();
        return null;
      }
    );
  }

  function bearerOf(headers) {
    if (!headers) return null;
    var v = (typeof Headers !== 'undefined' && headers instanceof Headers)
      ? headers.get('Authorization')
      : (headers.Authorization || headers.authorization);
    var m = /^Bearer\s+(.+)$/.exec(v || '');
    return m ? m[1] : null;
  }

  function withBearer(opts, token) {
    var h = opts.headers;
    var headers;
    if (typeof Headers !== 'undefined' && h instanceof Headers) {
      headers = new Headers(h);
      headers.set('Authorization', 'Bearer ' + token);
    } else {
      headers = Object.assign({}, h || {});
      delete headers.authorization;
      headers.Authorization = 'Bearer ' + token;
    }
    return Object.assign({}, opts, { headers: headers });
  }

  // Drop-in for fetch() on calls that send `Authorization: Bearer …`: same arguments, same
  // Response back. On a 401 it renews the session once and replays the request with the new
  // token. A call sent without a bearer header is passed through untouched (it never gains one).
  function authFetch(url, opts) {
    opts = opts || {};
    var used = bearerOf(opts.headers);
    return fetch(url, opts).then(function (res) {
      if (res.status !== 401 || !used) return res;
      return renewAfter401(used).then(function (fresh) {
        return fresh ? fetch(url, withBearer(opts, fresh)) : res;
      });
    });
  }

  // Attaches the bearer token, renews the session on a 401 (see authFetch) and unwraps the
  // { success, data } envelope.
  function apiFetch(path, opts) {
    opts = opts || {};
    var headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
    var token = getToken();
    if (token) headers['Authorization'] = 'Bearer ' + token;
    return authFetch(API_BASE + '/api/v1' + path, Object.assign({}, opts, { headers: headers }))
      .then(function (res) {
        if (res.status === 401 && token && !getToken()) throw new Error('Session expired');
        return unwrap(res);
      });
  }

  // One-time move for visitors who signed in before the cookie: swap the localStorage refresh
  // token for the cookie now, in the background. Offline or a server error: try again next visit.
  if (COOKIE_MODE && getRefreshToken()) {
    setTimeout(function () { refreshOnce().catch(function () {}); }, 0);
  }

  function redirectToPortal(role) {
    window.location.href = PORTAL_BY_ROLE[role] || '/';
  }

  return {
    getToken: getToken,
    getRefreshToken: getRefreshToken,
    getUser: getUser,
    isLoggedIn: isLoggedIn,
    sendOtp: sendOtp,
    verifyOtp: verifyOtp,
    refresh: refresh,
    logout: logout,
    logoutAllDevices: logoutAllDevices,
    apiFetch: apiFetch,
    authFetch: authFetch,
    revokeOnServer: revokeOnServer,
    canRefresh: canRefresh,
    redirectToPortal: redirectToPortal,
    storeSession: storeSession,
    clearSession: clearSession,
    PORTAL_BY_ROLE: PORTAL_BY_ROLE,
  };
  }

  global.RemontAuth = createSession({
    keys: { access: 'remont_access_token', refresh: 'remont_refresh_token', user: 'remont_user' },
    cookieMode: 'cookie',
    legacyKey: 'remont_token',
    notifications: true,
    afterLogout: '/',
  });
  global.RemontPartnerAuth = createSession({
    keys: { access: 'pr_token', refresh: 'pr_refresh_token', user: 'pr_user' },
    cookieMode: 'partner-cookie',
  });
})(window);
