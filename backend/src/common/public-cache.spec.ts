import { AddressInfo } from 'net';
import { Server } from 'http';
import { PublicResponseCache, publicCacheMiddleware, publicCacheTtlMs, isCacheablePath } from './public-cache';

const express = require('express');

/** A real Express app with the middleware in front of handlers that count database "builds". */
function makeApp(cache: PublicResponseCache) {
  const app = express();
  app.use(express.json());
  // Same order as app.setup.ts: everything defaults to no-store, then the cache middleware.
  app.use('/api/v1', (_req: any, res: any, next: any) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  app.use('/api/v1', publicCacheMiddleware(cache));
  const builds: Record<string, number> = {};
  const count = (k: string) => (builds[k] = (builds[k] || 0) + 1);
  app.get('/api/v1/services/categories', (req: any, res: any) => res.json({ city: req.query.city || null, build: count('cats:' + (req.query.city || '')) }));
  app.get('/api/v1/cities', (_req: any, res: any) => { count('cities'); res.status(500).json({ message: 'db down' }); });
  app.get('/api/v1/users/me', (_req: any, res: any) => res.json({ build: count('me') }));
  app.patch('/api/v1/admin/services/:id', (_req: any, res: any) => res.json({ ok: true }));
  app.patch('/api/v1/admin/broken', (_req: any, res: any) => res.status(400).json({ message: 'bad' }));
  app.post('/api/v1/orders', (_req: any, res: any) => res.json({ ok: true }));
  return { app, builds };
}

describe('public catalogue cache', () => {
  let server: Server; let base: string; let builds: Record<string, number>; let cache: PublicResponseCache; let clock: number;
  const get = (p: string, headers: Record<string, string> = {}) => fetch(base + p, { headers });
  const send = (method: string, p: string) => fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: '{}' });

  beforeEach(async () => {
    clock = 1_000_000;
    cache = new PublicResponseCache(60_000, () => clock);
    const made = makeApp(cache); builds = made.builds;
    server = made.app.listen(0);
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(() => new Promise((r) => server.close(r)));

  it('serves one rendering to everyone within the TTL', async () => {
    const a = await get('/api/v1/services/categories');
    const b = await get('/api/v1/services/categories');
    expect(a.headers.get('x-cache')).toBe('MISS');
    expect(b.headers.get('x-cache')).toBe('HIT');
    expect(await b.json()).toEqual(await a.json());
    expect(b.headers.get('content-type')).toMatch(/application\/json/);
    expect(builds['cats:']).toBe(1);
  });

  it('keys on the query: ?city=bhopal and ?city=indore are different entries', async () => {
    expect((await (await get('/api/v1/services/categories?city=bhopal')).json()).city).toBe('bhopal');
    expect((await (await get('/api/v1/services/categories?city=indore')).json()).city).toBe('indore');
    expect((await (await get('/api/v1/services/categories?city=bhopal')).json()).city).toBe('bhopal');
    expect(builds['cats:bhopal']).toBe(1);
    expect(builds['cats:indore']).toBe(1);
  });

  it('never caches routes outside the public list (e.g. /users/me)', async () => {
    await get('/api/v1/users/me', { authorization: 'Bearer x' });
    const r = await get('/api/v1/users/me', { authorization: 'Bearer x' });
    expect(r.headers.get('x-cache')).toBeNull();
    expect(builds.me).toBe(2);
    expect(isCacheablePath('/api/v1/users/me')).toBe(false);
    expect(isCacheablePath('/api/v1/admin/services')).toBe(false);
    expect(isCacheablePath('/api/v1/orders/my')).toBe(false);
  });

  it('browser caching only without a login token; signed-in requests keep no-store semantics', async () => {
    const anon = await get('/api/v1/services/categories');
    expect(anon.headers.get('cache-control')).toBe('public, max-age=60');
    const signed = await get('/api/v1/services/categories', { authorization: 'Bearer abc' });
    expect(signed.headers.get('cache-control')).toBe('no-store');
    const withCookie = await get('/api/v1/services/categories', { cookie: 'session=abc' });
    expect(withCookie.headers.get('cache-control')).toBe('no-store');
  });

  it('errors are never stored', async () => {
    await get('/api/v1/cities'); await get('/api/v1/cities');
    expect(builds.cities).toBe(2);
  });

  it('a successful admin change clears the cache; failed changes and customer orders do not', async () => {
    await get('/api/v1/services/categories');
    await send('PATCH', '/api/v1/admin/broken');
    await send('POST', '/api/v1/orders');
    expect((await get('/api/v1/services/categories')).headers.get('x-cache')).toBe('HIT');
    await send('PATCH', '/api/v1/admin/services/s1');
    expect((await get('/api/v1/services/categories')).headers.get('x-cache')).toBe('MISS');
    expect(builds['cats:']).toBe(2);
  });

  it('after expiry one request rebuilds while the others still get the previous copy', async () => {
    await get('/api/v1/services/categories');
    clock += 61_000;
    expect(cache.lookup('/api/v1/services/categories')).toBe('refresh');      // first one refreshes
    expect(cache.lookup('/api/v1/services/categories')).toHaveProperty('body'); // the rest: stale copy
    cache.release('/api/v1/services/categories');
    const r = await get('/api/v1/services/categories');                         // refresher via HTTP
    expect(r.headers.get('x-cache')).toBe('MISS');
    expect((await get('/api/v1/services/categories')).headers.get('x-cache')).toBe('HIT');
    expect(builds['cats:']).toBe(2);
  });
});

describe('publicCacheTtlMs', () => {
  it('60 s by default, 0 switches it off, capped at 10 minutes, off in jest unless set', () => {
    expect(publicCacheTtlMs({})).toBe(60_000);
    expect(publicCacheTtlMs({ PUBLIC_CACHE_TTL_SECONDS: '0' })).toBe(0);
    expect(publicCacheTtlMs({ PUBLIC_CACHE_TTL_SECONDS: '5000' })).toBe(600_000);
    expect(publicCacheTtlMs({ PUBLIC_CACHE_TTL_SECONDS: 'abc' })).toBe(0);
    expect(publicCacheTtlMs({ NODE_ENV: 'test' })).toBe(0);
    expect(publicCacheTtlMs({ NODE_ENV: 'test', PUBLIC_CACHE_TTL_SECONDS: '30' })).toBe(30_000);
  });

  it('matches the public routes the website and apps load', () => {
    for (const p of ['/api/v1/services', '/api/v1/services/categories', '/api/v1/services/categories/PLUMBING',
      '/api/v1/services/category-page/plumbing', '/api/v1/services/cms7pqjyy006zpwqfdxe0e8hv', '/api/v1/products',
      '/api/v1/products/by-categories', '/api/v1/cms/settings', '/api/v1/cms/banners', '/api/v1/cities',
      '/api/v1/amc/plans', '/api/v1/legal/policies']) expect(isCacheablePath(p)).toBe(true);
    for (const p of ['/api/v1/services/search', '/api/v1/services/discover', '/api/v1/cart', '/api/v1/amc/my',
      '/api/v1/admin/legal/policies', '/api/v1/products/some-slug/reviews']) expect(isCacheablePath(p)).toBe(false);
  });
});
