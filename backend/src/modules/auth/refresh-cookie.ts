import { Request, Response } from 'express';

/**
 * Website refresh token in an httpOnly cookie.
 *
 * Only a client that asks for it (header `X-Remont-Session: cookie`, sent by
 * frontend/shared/remont-auth.js) gets the cookie, and then the refresh token is left out of the
 * JSON body so page scripts never see it. The mobile apps do not send the header and keep
 * getting the token in the body, exactly as before.
 *
 * The website reaches the API through the Vercel `/api/*` rewrite, so the cookie is first-party
 * on www.remontindia.com. Path is limited to the auth routes: the cookie is not sent with any
 * other API call.
 */
export const REFRESH_COOKIE = 'remont_rt';
export const REFRESH_COOKIE_PATH = '/api/v1/auth';
export const SESSION_MODE_HEADER = 'x-remont-session';

export function wantsCookie(req: Request): boolean {
  const v = req.headers[SESSION_MODE_HEADER];
  return (Array.isArray(v) ? v[0] : v) === 'cookie';
}

export function readRefreshCookie(req: Request): string | undefined {
  const raw = req.headers.cookie;
  if (!raw) return undefined;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === REFRESH_COOKIE) {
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
export function setRefreshCookie(res: Response, token: string, expiresAt: Date) {
  res.cookie(REFRESH_COOKIE, token, { ...baseOptions(), expires: expiresAt });
}

export function clearRefreshCookie(res: Response) {
  res.clearCookie(REFRESH_COOKIE, baseOptions());
}

/** Expiry of a JWT from its `exp` claim (no verification; the token was just signed or verified). */
export function jwtExpiry(token: string): Date {
  const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  return new Date(payload.exp * 1000);
}
