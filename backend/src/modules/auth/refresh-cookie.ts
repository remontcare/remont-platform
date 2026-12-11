import { Request, Response } from 'express';

/**
 * Website refresh token in an httpOnly cookie.
 *
 * Only a client that asks for it (header `X-Remont-Session: cookie`, sent by
 * frontend/shared/remont-auth.js) gets the cookie, and then the refresh token is left out of the
 * JSON body so page scripts never see it. The mobile apps do not send the header and keep
 * getting the token in the body, exactly as before.
 *
 * Two separate sessions can live in one browser: the customer/portal session (`cookie` →
 * remont_rt) and the mobile partner widget on the home page (`partner-cookie` → remont_prt), so a
 * partner login there never replaces the customer's session.
 *
 * The website reaches the API through the Vercel `/api/*` rewrite, so the cookie is first-party
 * on www.remontindia.com. Path is limited to the auth routes: the cookie is not sent with any
 * other API call.
 */
export const REFRESH_COOKIE = 'remont_rt';
export const PARTNER_REFRESH_COOKIE = 'remont_prt';
const COOKIE_BY_MODE: Record<string, string> = { cookie: REFRESH_COOKIE, 'partner-cookie': PARTNER_REFRESH_COOKIE };
export const REFRESH_COOKIE_PATH = '/api/v1/auth';
export const SESSION_MODE_HEADER = 'x-remont-session';

/** The cookie this client asked for, or null (apps: refresh token stays in the body). */
export function cookieNameFor(req: Request): string | null {
  const v = req.headers[SESSION_MODE_HEADER];
  return COOKIE_BY_MODE[(Array.isArray(v) ? v[0] : v) || ''] ?? null;
}

export function wantsCookie(req: Request): boolean {
  return cookieNameFor(req) !== null;
}

export function readRefreshCookie(req: Request, name: string = cookieNameFor(req) ?? REFRESH_COOKIE): string | undefined {
  const raw = req.headers.cookie;
  if (!raw) return undefined;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) {
      const v = part.slice(i + 1).trim();
      try { return decodeURIComponent(v) || undefined; } catch { return v || undefined; }
    }
  }
  return undefined;
}

function baseOptions() {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict' as const,
    path: REFRESH_COOKIE_PATH,
  };
}

/** expiresAt = the refresh token's own expiry, so the cookie never outlives the session. */
export function setRefreshCookie(res: Response, token: string, expiresAt: Date, name: string = REFRESH_COOKIE) {
  res.cookie(name, token, { ...baseOptions(), expires: expiresAt });
}

export function clearRefreshCookie(res: Response, name: string = REFRESH_COOKIE) {
  res.clearCookie(name, baseOptions());
}

/** Expiry of a JWT from its `exp` claim (no verification; the token was just signed or verified). */
export function jwtExpiry(token: string): Date {
  const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  return new Date(payload.exp * 1000);
}
