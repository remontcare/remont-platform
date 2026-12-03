import type { Request, Response, NextFunction } from 'express';

/**
 * Short-lived cache for the PUBLIC catalogue GET endpoints every website / app visitor loads
 * (categories, services, products, CMS settings, cities…). These responses do not depend on who
 * is asking — only on the URL and its query (e.g. ?city=bhopal), which is the cache key — so one
 * rendering is reused for everyone for up to TTL seconds instead of rebuilding ~1.5 MB of JSON
 * from the database for every visitor.
 *
 * Safety rules:
 *  - Only the routes in CACHEABLE (all @Public and user-independent). Nothing else is touched.
 *  - Only successful (200) GET responses are stored.
 *  - Any successful change through admin / seller / CMS routes clears the whole cache at once.
 *  - Browsers may reuse the response for 60 s (Cache-Control: public) only when the request
 *    carries no login token; signed-in requests keep `no-store`.
 *  - When an entry expires, the first request rebuilds it while the others still get the
 *    previous copy, so a crowd never hits the database all at once.
 *  - PUBLIC_CACHE_TTL_SECONDS=0 switches it off (kill switch). Off under NODE_ENV=test.
 *  - Per process: with more than one API instance each keeps its own copy (same TTL).
 */
const CACHEABLE: RegExp[] = [
  /^\/api\/v1\/services(\/categories(\/[^/]+)?|\/popular|\/premium|\/category-page\/[^/]+|\/c[a-z0-9]{20,30})?$/,
  /^\/api\/v1\/products(\/by-categories|\/categories)?$/,
  /^\/api\/v1\/cms\/(settings|banners|faqs)$/,
  /^\/api\/v1\/cities$/,
  /^\/api\/v1\/amc\/plans$/,
  /^\/api\/v1\/legal\/policies$/,
];
/** Changes through these routes can alter catalogue / CMS data → clear the cache when one succeeds. */
const INVALIDATES = /^\/api\/v1\/(admin|products|vendors\/product|cms|ai\/tools|catalog-relations|catalog-variants|cities|legal)(\/|$|\?)/;

const MAX_ENTRIES = 500;

interface Entry { body: string; expiresAt: number; refreshing: boolean }

export class PublicResponseCache {
  private entries = new Map<string, Entry>();
  constructor(readonly ttlMs: number, private now: () => number = Date.now) {}

  get enabled() { return this.ttlMs > 0; }

  /** Fresh entry → serve. Expired → serve stale to everyone except one request that refreshes. */
  lookup(key: string): { body: string } | 'refresh' | null {
    const e = this.entries.get(key);
    if (!e) return null;
    if (e.expiresAt > this.now()) return { body: e.body };
    if (!e.refreshing) { e.refreshing = true; return 'refresh'; }
    return { body: e.body };
  }

  set(key: string, body: string) {
    if (!this.entries.has(key) && this.entries.size >= MAX_ENTRIES) {
      this.entries.delete(this.entries.keys().next().value as string); // drop the oldest
    }
    this.entries.set(key, { body, expiresAt: this.now() + this.ttlMs, refreshing: false });
  }

  /** The refreshing request failed — let the next request try again. */
  release(key: string) {
    const e = this.entries.get(key);
    if (e) e.refreshing = false;
  }

  clear() { this.entries.clear(); }
  get size() { return this.entries.size; }
}

export function publicCacheTtlMs(env: Record<string, string | undefined> = process.env): number {
  if (env.NODE_ENV === 'test' && env.PUBLIC_CACHE_TTL_SECONDS === undefined) return 0;
  const raw = env.PUBLIC_CACHE_TTL_SECONDS;
  const secs = raw === undefined || raw.trim() === '' ? 60 : Number(raw);
  return Number.isFinite(secs) && secs > 0 ? Math.min(secs, 600) * 1000 : 0;
}

export function isCacheablePath(path: string) {
  return CACHEABLE.some((re) => re.test(path));
}

export function publicCacheMiddleware(cache = new PublicResponseCache(publicCacheTtlMs())) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!cache.enabled) return next();
    const url = req.originalUrl || req.url;
    const path = url.split('?')[0];

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (INVALIDATES.test(path)) {
        res.on('finish', () => { if (res.statusCode < 400) cache.clear(); });
      }
      return next();
    }
    if (req.method !== 'GET' || !isCacheablePath(path)) return next();

    // Browsers / proxies may keep it briefly only when nobody is signed in on this request. Login
    // is Bearer-token only today; a request carrying any cookie is treated as signed-in too.
    if (!req.headers.authorization && !req.headers.cookie) res.setHeader('Cache-Control', 'public, max-age=60');

    const hit = cache.lookup(url);
    if (hit && hit !== 'refresh') {
      res.setHeader('X-Cache', 'HIT');
      res.type('application/json');
      res.status(200).send(hit.body);
      return;
    }
    res.setHeader('X-Cache', 'MISS');
    let stored = false;
    const send = res.send.bind(res);
    res.send = ((body: any) => {
      if (!stored && res.statusCode === 200 && typeof body === 'string') { cache.set(url, body); stored = true; }
      return send(body);
    }) as any;
    if (hit === 'refresh') res.on('finish', () => { if (!stored) cache.release(url); });
    next();
  };
}
