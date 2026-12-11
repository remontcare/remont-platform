import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { AuthService, AuthController } from './auth.module';
import { readRefreshCookie, REFRESH_COOKIE } from './refresh-cookie';
import { RotationGrace, GRACE_MS } from './rotation-grace';

process.env.JWT_SECRET = 'test-access-secret';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';

// ── In-memory stand-in for the two Prisma tables refresh() touches ──
function fakePrisma() {
  const sessions: any[] = [];
  const users = [{ id: 'u1', phone: '+919425442156', role: 'CUSTOMER' }];
  let seq = 0;
  return {
    sessions,
    user: { findUnique: async ({ where }: any) => users.find((u) => u.id === where.id) ?? null },
    refreshSession: {
      create: async ({ data }: any) => { const row = { id: 's' + ++seq, revokedAt: null, ...data }; sessions.push(row); return row; },
      findUnique: async ({ where }: any) => sessions.find((s) => s.tokenId === where.tokenId) ?? null,
      updateMany: async ({ where, data }: any) => {
        const hit = sessions.filter((s) =>
          (where.id === undefined || s.id === where.id) &&
          (where.tokenId === undefined || s.tokenId === where.tokenId) &&
          (where.revokedAt !== null || s.revokedAt === null));
        hit.forEach((s) => Object.assign(s, data));
        return { count: hit.length };
      },
    },
  };
}

const req: any = { headers: { 'user-agent': 'jest' }, ip: '127.0.0.1' };
const live = (prisma: any) => prisma.sessions.filter((s: any) => !s.revokedAt).length;

function setup() {
  const prisma = fakePrisma();
  const jwt = new JwtService({ secret: process.env.JWT_SECRET, signOptions: { expiresIn: '7d' } });
  const service = new AuthService(prisma as any, jwt, {} as any);
  return { prisma, service };
}
async function login(service: AuthService) {
  return (service as any).issueTokens('u1', '+919425442156', 'CUSTOMER', 'WEB', req);
}

describe('refresh rotation + 30 s grace', () => {
  let now = 1_000_000;
  beforeEach(() => { now = Date.now(); jest.spyOn(Date, 'now').mockImplementation(() => now); });
  afterEach(() => jest.restoreAllMocks());

  it('rotates: old token revoked, a new pair returned, exactly one live session', async () => {
    const { prisma, service } = setup();
    const first = await login(service);
    const next = await service.refresh(first.refreshToken, req);
    expect(next.refreshToken).not.toBe(first.refreshToken);
    expect(live(prisma)).toBe(1);
  });

  it('two tabs refreshing the same token at once get the SAME new pair (no theft, one rotation)', async () => {
    const { prisma, service } = setup();
    const first = await login(service);
    const [a, b] = await Promise.all([service.refresh(first.refreshToken, req), service.refresh(first.refreshToken, req)]);
    expect(b).toEqual(a);
    expect(prisma.sessions.length).toBe(2);
    expect(live(prisma)).toBe(1);
  });

  it('the old token again 10 s later still returns that same pair', async () => {
    const { service } = setup();
    const first = await login(service);
    const a = await service.refresh(first.refreshToken, req);
    now += 10_000;
    expect(await service.refresh(first.refreshToken, req)).toEqual(a);
  });

  it('the old token after the 30 s grace is refused', async () => {
    const { service } = setup();
    const first = await login(service);
    await service.refresh(first.refreshToken, req);
    now += GRACE_MS + 1_000;
    await expect(service.refresh(first.refreshToken, req)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('inside the grace, nothing is handed back once the new session was logged out', async () => {
    const { service } = setup();
    const first = await login(service);
    const a = await service.refresh(first.refreshToken, req);
    await service.logout(a.refreshToken);
    await expect(service.refresh(first.refreshToken, req)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('a logged-out token (never rotated) is refused at once', async () => {
    const { service } = setup();
    const first = await login(service);
    await service.logout(first.refreshToken);
    await expect(service.refresh(first.refreshToken, req)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('a token whose hash does not match the session is refused, even inside the grace', async () => {
    const { prisma, service } = setup();
    const first = await login(service);
    await service.refresh(first.refreshToken, req);
    prisma.sessions[0].tokenHash = 'x';
    await expect(service.refresh(first.refreshToken, req)).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

describe('RotationGrace', () => {
  it('a failed rotation is not replayed to the next caller', async () => {
    const g = new RotationGrace(() => 0);
    await expect(g.start('j1', async () => { throw new Error('db down'); })).rejects.toThrow('db down');
    await Promise.resolve();
    expect(g.get('j1')).toBeUndefined();
  });
});

// ── Controller: cookie for the website, body for the apps ──
function fakeRes() {
  const res: any = { cookies: {} as Record<string, any>, cleared: [] as string[] };
  res.cookie = (name: string, value: string, opts: any) => { res.cookies[name] = { value, opts }; };
  res.clearCookie = (name: string, opts: any) => { res.cleared.push(name); res.clearOpts = opts; };
  return res;
}
const webReq = (extra: any = {}) => ({ headers: { 'x-remont-session': 'cookie', 'user-agent': 'jest', ...extra }, ip: '1.1.1.1' }) as any;
const appReq = () => ({ headers: { 'user-agent': 'dart' }, ip: '1.1.1.1' }) as any;

describe('AuthController cookie mode', () => {
  it('website login: refresh token goes into an httpOnly, SameSite=Strict, auth-path cookie and NOT the body', async () => {
    const { service } = setup();
    const pair = await login(service);
    jest.spyOn(service, 'verifyOtp').mockResolvedValue({ user: { id: 'u1' }, ...pair } as any);
    const res = fakeRes();
    const body: any = await new AuthController(service).verifyOtp({} as any, webReq(), res);
    expect(body.refreshToken).toBeUndefined();
    expect(body.accessToken).toBe(pair.accessToken);
    const c = res.cookies[REFRESH_COOKIE];
    expect(c.value).toBe(pair.refreshToken);
    expect(c.opts).toMatchObject({ httpOnly: true, sameSite: 'strict', path: '/api/v1/auth' });
    expect(c.opts.expires.getTime()).toBeGreaterThan(Date.now());
  });

  it('app login (no header): body unchanged, no cookie', async () => {
    const { service } = setup();
    const pair = await login(service);
    jest.spyOn(service, 'verifyOtp').mockResolvedValue({ user: { id: 'u1' }, ...pair } as any);
    const res = fakeRes();
    const body: any = await new AuthController(service).verifyOtp({} as any, appReq(), res);
    expect(body.refreshToken).toBe(pair.refreshToken);
    expect(res.cookies[REFRESH_COOKIE]).toBeUndefined();
  });

  it('website refresh from the cookie alone rotates and sets the new cookie', async () => {
    const { service } = setup();
    const pair = await login(service);
    const res = fakeRes();
    const body: any = await new AuthController(service).refresh({}, webReq({ cookie: `a=1; ${REFRESH_COOKIE}=${pair.refreshToken}` }), res);
    expect(body.accessToken).toBeTruthy();
    expect(body.refreshToken).toBeUndefined();
    expect(res.cookies[REFRESH_COOKIE].value).not.toBe(pair.refreshToken);
  });

  it('existing visitor: localStorage token in the body moves into the cookie (no forced logout)', async () => {
    const { service } = setup();
    const pair = await login(service);
    const res = fakeRes();
    const body: any = await new AuthController(service).refresh({ refreshToken: pair.refreshToken }, webReq(), res);
    expect(body.refreshToken).toBeUndefined();
    expect(res.cookies[REFRESH_COOKIE].value).toBeTruthy();
  });

  it('app refresh keeps the body token', async () => {
    const { service } = setup();
    const pair = await login(service);
    const body: any = await new AuthController(service).refresh({ refreshToken: pair.refreshToken }, appReq(), fakeRes());
    expect(body.refreshToken).toBeTruthy();
  });

  it('a refused cookie is cleared; no token at all → 401', async () => {
    const { service } = setup();
    const res = fakeRes();
    await expect(new AuthController(service).refresh({}, webReq({ cookie: `${REFRESH_COOKIE}=bad.token.here` }), res))
      .rejects.toBeInstanceOf(UnauthorizedException);
    expect(res.cleared).toContain(REFRESH_COOKIE);
    await expect(new AuthController(service).refresh({}, webReq(), fakeRes())).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('logout revokes the cookie session and clears the cookie', async () => {
    const { prisma, service } = setup();
    const pair = await login(service);
    const res = fakeRes();
    await new AuthController(service).logout({}, webReq({ cookie: `${REFRESH_COOKIE}=${pair.refreshToken}` }), res);
    expect(live(prisma)).toBe(0);
    expect(res.cleared).toContain(REFRESH_COOKIE);
  });

  it('readRefreshCookie ignores other cookies and missing headers', () => {
    expect(readRefreshCookie({ headers: {} } as any)).toBeUndefined();
    expect(readRefreshCookie({ headers: { cookie: 'x=1; remont_rtx=2' } } as any)).toBeUndefined();
    expect(readRefreshCookie({ headers: { cookie: 'x=1;remont_rt=abc' } } as any)).toBe('abc');
  });
});

describe('partner widget session is kept apart from the customer session', () => {
  const partnerReq = (extra: any = {}) => ({ headers: { 'x-remont-session': 'partner-cookie', 'user-agent': 'jest', ...extra }, ip: '1.1.1.1' }) as any;

  it('partner login sets remont_prt and leaves remont_rt alone', async () => {
    const { service } = setup();
    const pair = await login(service);
    jest.spyOn(service, 'verifyOtp').mockResolvedValue({ user: { id: 'u1' }, ...pair } as any);
    const res = fakeRes();
    const body: any = await new AuthController(service).verifyOtp({} as any, partnerReq(), res);
    expect(body.refreshToken).toBeUndefined();
    expect(res.cookies['remont_prt'].value).toBe(pair.refreshToken);
    expect(res.cookies[REFRESH_COOKIE]).toBeUndefined();
  });

  it('partner refresh reads only remont_prt, even when a customer cookie is present', async () => {
    const { service } = setup();
    const customer = await login(service);
    const partner = await login(service);
    const res = fakeRes();
    await new AuthController(service).refresh({}, partnerReq({ cookie: `remont_rt=${customer.refreshToken}; remont_prt=${partner.refreshToken}` }), res);
    expect(res.cookies['remont_prt'].value).toBeTruthy();
    expect(res.cookies[REFRESH_COOKIE]).toBeUndefined();
    // the customer's token was not spent
    const again = await service.refresh(customer.refreshToken, req);
    expect(again.accessToken).toBeTruthy();
  });

  it('partner logout clears only remont_prt', async () => {
    const { service } = setup();
    const partner = await login(service);
    const res = fakeRes();
    await new AuthController(service).logout({}, partnerReq({ cookie: `remont_prt=${partner.refreshToken}` }), res);
    expect(res.cleared).toEqual(['remont_prt']);
  });
});
