import { Injectable, Logger, Module } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.module';
import { isReviewTestPhone } from '../../common/review-account';
import { partnerCodeOf } from '../../common/order-view';

/**
 * WEBSITE -> REMONT ONE CRM ORDER SYNC
 *
 * The CRM mirrors EVERY real order of this website (website, mobile app and
 * WhatsApp cart-link orders), so its Orders list, Finance and CEO reports see
 * the business as it really is. Two ways, both carrying the same payload:
 *
 *  1. PUSH (instant, fire-and-forget) — notify():
 *       order.created    checkout created the MasterOrder (crmRef when it came
 *                        from a CRM WhatsApp cart link)
 *       order.paid       confirmPayment() verified the online payment
 *       order.confirmed  a pending online order switched to Cash on Delivery
 *  2. PULL (catch-up, used by the CRM every few minutes) — listChanged():
 *       every order (MasterOrder, or an older stand-alone Order) whose own row or
 *       any of its jobs changed since a time, as "order.updated". This is how the
 *       CRM learns about job progress, completion, cancellation and refunds —
 *       those happen on the child Orders (MasterOrder.status stays CONFIRMED) —
 *       and how it copies the orders placed before the sync existed.
 *
 * The website stays the source of truth: the CRM only mirrors what happened
 * here, it never creates or confirms website orders itself.
 *
 * STATUS sent = the order's effective status, derived from its jobs:
 *   master CANCELLED/REFUNDED                    -> that
 *   every job cancelled/refunded                 -> CANCELLED (REFUNDED if any refund)
 *   every live job COMPLETED/INVOICED/CLOSED     -> COMPLETED
 *   any live job assigned/en route/started/...   -> IN_PROGRESS
 *   else the master's own status (PENDING_PAYMENT / CONFIRMED)
 * AMOUNT sent = sum of the live (not cancelled/refunded) jobs' totals, so extra
 * work and partial cancellations are counted; falls back to the order total.
 *
 * JOBS sent = one entry per job (child order): partner (public partner code +
 * name, never the phone), handed over / started / completed / cancelled times,
 * who cancelled (CUSTOMER | PARTNER | ADMIN | SYSTEM, from the job timeline) and
 * why, and how often partners gave the job back (PARTNER_REJECTED) and why. The
 * CRM uses it for the order's job trail, its Lost sales report and the staff
 * tasks that try to save a cancelled or stuck job.
 *
 * CONFIG: CRM_ORDER_WEBHOOK_URL (the CRM's /integrations/website/orders) and
 * AI_CATALOG_API_KEY (the same key the CRM already uses for ai-catalog, sent as
 * x-ai-catalog-key; the pull endpoint is behind the same key). Unset URL => push off.
 *
 * NEVER affects checkout/payment: push is fire-and-forget, errors are only logged.
 */
export type CrmOrderEvent = 'order.created' | 'order.paid' | 'order.confirmed' | 'order.updated';

const DONE = new Set(['COMPLETED', 'INVOICED', 'CLOSED']);
const DEAD = new Set(['CANCELLED', 'REFUNDED']);
const WORKING = new Set(['VENDOR_ASSIGNED', 'VENDOR_EN_ROUTE', 'STARTED', 'IN_PROGRESS', 'EXTRA_WORK_ADDED']);
const MAX_PAGE = 200;

const TRAIL = ['VENDOR_ASSIGNED', 'CANCELLED', 'PARTNER_REJECTED'];
const MAX_JOBS = 50;
// Matches STOCK_HOLD_EXPIRED_REASON (stock-hold-expiry.service.ts) for rows written before the timeline existed.
const SYSTEM_REASON = /hold expired|payment not (completed|received)/i;

const CHILD_INCLUDE = {
  service: { select: { id: true, name: true } },
  items: { select: { productId: true, quantity: true, product: { select: { name: true } } } },
  vendor: { select: { id: true, fullName: true, businessName: true } },
  timeline: {
    where: { status: { in: TRAIL } },
    select: { status: true, note: true, actorId: true, actorRole: true, createdAt: true },
    orderBy: { createdAt: 'asc' as const },
  },
};

type Item = { type: 'service' | 'product'; id: string; name: string; quantity: number };

/** The order's status as the customer/business sees it (see the header). */
export function effectiveStatus(masterStatus: string | null, jobs: { status: string }[]): string {
  if (masterStatus && DEAD.has(masterStatus)) return masterStatus;
  const live = jobs.filter((j) => !DEAD.has(j.status));
  if (jobs.length && !live.length) return jobs.some((j) => j.status === 'REFUNDED') ? 'REFUNDED' : 'CANCELLED';
  if (live.length && live.every((j) => DONE.has(j.status))) return 'COMPLETED';
  if (live.some((j) => WORKING.has(j.status) || DONE.has(j.status))) return 'IN_PROGRESS';
  return masterStatus || live[0]?.status || 'PENDING_PAYMENT';
}

function money(v: any): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function liveTotal(jobs: { status: string; totalAmount: any }[], fallback: any): number {
  const live = jobs.filter((j) => !DEAD.has(j.status));
  const sum = live.reduce((s, j) => s + money(j.totalAmount), 0);
  return live.length && sum > 0 ? Math.round(sum * 100) / 100 : money(fallback);
}

function itemsOf(jobs: any[]): Item[] {
  const items: Item[] = [];
  for (const c of jobs) {
    if (c.service) items.push({ type: 'service', id: c.service.id, name: c.service.name, quantity: 1 });
    for (const it of c.items || []) {
      items.push({ type: 'product', id: it.productId, name: it.product?.name || 'Product', quantity: it.quantity });
    }
  }
  return items;
}

function iso(d: any): string | null {
  return d ? new Date(d).toISOString() : null;
}

/** Who cancelled a job, from its timeline (the reason text only as a fallback for old rows). */
export function cancelledBy(job: any): 'CUSTOMER' | 'PARTNER' | 'ADMIN' | 'SYSTEM' | null {
  if (!DEAD.has(job.status)) return null;
  const rows = (job.timeline || []).filter((t: any) => t.status === 'CANCELLED');
  const t = rows[rows.length - 1];
  if (t) {
    if (t.actorRole === 'CUSTOMER') return 'CUSTOMER';
    if (t.actorRole === 'SERVICE_VENDOR') return 'PARTNER';
    if (['ADMIN', 'SUPER_ADMIN', 'CRM_AGENT'].includes(t.actorRole)) return t.actorId ? 'ADMIN' : 'SYSTEM';
  }
  const reason = String(job.cancelReason || '');
  if (/^admin:/i.test(reason)) return 'ADMIN';
  if (SYSTEM_REASON.test(reason)) return 'SYSTEM';
  return null;
}

/** The job trail the CRM records (see the header). */
export function jobsOf(jobs: any[]) {
  return jobs.slice(0, MAX_JOBS).map((j) => {
    const tl = (j.timeline || []) as any[];
    const rejected = tl.filter((t) => t.status === 'PARTNER_REJECTED');
    const lastReject = rejected[rejected.length - 1];
    const assigned = tl.filter((t) => t.status === 'VENDOR_ASSIGNED');
    return {
      jobNo: j.orderNumber,
      type: j.type || null,
      status: j.status,
      partnerCode: j.vendorId ? partnerCodeOf(j.vendorId) : null,
      partnerName: j.vendor ? (j.vendor.businessName || j.vendor.fullName || null) : null,
      assignedAt: j.vendorId && assigned.length ? iso(assigned[assigned.length - 1].createdAt) : null,
      startedAt: iso(j.startedAt),
      completedAt: iso(j.completedAt),
      cancelledAt: iso(j.cancelledAt),
      cancelReason: j.cancelReason || null,
      cancelledBy: cancelledBy(j),
      partnerRejections: rejected.length,
      lastRejectReason: lastReject?.note || null,
      lastRejectAt: lastReject ? iso(lastReject.createdAt) : null,
      amount: money(j.totalAmount),
    };
  });
}

function latest(...dates: (Date | null | undefined)[]): Date {
  return dates.filter(Boolean).reduce((a: any, b: any) => (b > a ? b : a), new Date(0)) as Date;
}

@Injectable()
export class CrmOrderSyncService {
  private readonly logger = new Logger('CrmOrderSync');

  constructor(private prisma: PrismaService) {}

  notify(masterOrderId: string, event: CrmOrderEvent, crmRef?: string): void {
    this.send(masterOrderId, event, crmRef).catch((e) =>
      this.logger.warn(`CRM order sync failed (${event}): ${e?.message || e}`));
  }

  /** One MasterOrder as the CRM payload. */
  private masterPayload(mo: any, event: CrmOrderEvent, crmRef?: string | null) {
    const jobs = (mo.childOrders || []) as any[];
    return {
      event,
      crmRef: crmRef ?? null,
      masterOrderNumber: mo.masterOrderNumber,
      status: effectiveStatus(mo.status, jobs),
      paymentStatus: mo.paymentStatus,
      paymentMethod: mo.paymentMethod,
      totalAmount: liveTotal(jobs, mo.totalAmount),
      customerName: mo.guestName || mo.customer?.name || null,
      customerPhone: mo.guestPhone || mo.customer?.phone || null,
      city: mo.snapshotCity,
      channel: mo.channel || null,
      items: itemsOf(jobs),
      jobs: jobsOf(jobs),
      createdAt: mo.createdAt ? new Date(mo.createdAt).toISOString() : null,
      updatedAt: latest(mo.updatedAt, ...jobs.map((j) => j.updatedAt)).toISOString(),
      occurredAt: new Date().toISOString(),
    };
  }

  /** An older stand-alone Order (no MasterOrder) as the CRM payload. */
  private standalonePayload(o: any) {
    return {
      event: 'order.updated' as CrmOrderEvent,
      crmRef: null,
      masterOrderNumber: o.orderNumber,
      status: effectiveStatus(null, [o]),
      paymentStatus: o.paymentStatus,
      paymentMethod: o.paymentMethod,
      totalAmount: money(o.totalAmount),
      customerName: o.guestName || o.customer?.name || null,
      customerPhone: o.guestPhone || o.customer?.phone || null,
      city: o.snapshotCity,
      channel: o.channel || null,
      items: itemsOf([o]),
      jobs: jobsOf([o]),
      createdAt: o.createdAt ? new Date(o.createdAt).toISOString() : null,
      updatedAt: latest(o.updatedAt).toISOString(),
      occurredAt: new Date().toISOString(),
    };
  }

  async buildPayload(masterOrderId: string, event: CrmOrderEvent, crmRef?: string) {
    const mo = await this.prisma.masterOrder.findUnique({
      where: { id: masterOrderId },
      include: { customer: { select: { name: true, phone: true } }, childOrders: { include: CHILD_INCLUDE } },
    });
    if (!mo) return null;
    return this.masterPayload(mo, event, crmRef);
  }

  /**
   * Orders changed since `since` (oldest change first), at most `limit`, and
   * `nextSince`: where the CRM asks from next time. Repeats are harmless (the
   * CRM sync is idempotent by order number), skipping is not — so when a scan
   * was cut short, nextSince never passes the last row it actually scanned.
   */
  async listChanged(since: Date, limit = 100) {
    const take = Math.max(1, Math.min(limit, MAX_PAGE));
    const scan = take * 5;               // jobs per order are few; enough candidates for one page
    const [masters, jobs] = await Promise.all([
      this.prisma.masterOrder.findMany({
        where: { updatedAt: { gte: since } }, select: { id: true, updatedAt: true },
        orderBy: { updatedAt: 'asc' }, take: scan }),
      this.prisma.order.findMany({
        where: { updatedAt: { gte: since } }, select: { id: true, masterOrderId: true, updatedAt: true },
        orderBy: { updatedAt: 'asc' }, take: scan }),
    ]);
    const masterIds = new Set<string>(masters.map((m) => m.id));
    const loneIds: string[] = [];
    for (const j of jobs) {
      if (j.masterOrderId) masterIds.add(j.masterOrderId);
      else loneIds.push(j.id);
    }
    const [mos, lone] = await Promise.all([
      masterIds.size ? this.prisma.masterOrder.findMany({
        where: { id: { in: [...masterIds] } },
        include: { customer: { select: { name: true, phone: true } }, childOrders: { include: CHILD_INCLUDE } },
      }) : [],
      loneIds.length ? this.prisma.order.findMany({
        where: { id: { in: loneIds } },
        include: { customer: { select: { name: true, phone: true } }, ...CHILD_INCLUDE },
      }) : [],
    ]);
    const all = [
      ...mos.map((mo: any) => this.masterPayload(mo, 'order.updated')),
      ...lone.map((o: any) => this.standalonePayload(o)),
    ]
      // Play review demo orders are not business: the CRM never sees them.
      .filter((p) => !isReviewTestPhone(p.customerPhone))
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    const orders = all.slice(0, take);
    // Upper bound of what this call has seen completely.
    const bounds: string[] = [];
    if (all.length > take) bounds.push(orders[orders.length - 1].updatedAt);
    if (masters.length === scan) bounds.push(new Date(masters[scan - 1].updatedAt).toISOString());
    if (jobs.length === scan) bounds.push(new Date(jobs[scan - 1].updatedAt).toISOString());
    const hasMore = bounds.length > 0;
    const nextSince = hasMore
      ? bounds.sort()[0]
      : (orders.length ? orders[orders.length - 1].updatedAt : since.toISOString());
    return { orders, hasMore, nextSince };
  }

  private async send(masterOrderId: string, event: CrmOrderEvent, crmRef?: string) {
    const url = (process.env.CRM_ORDER_WEBHOOK_URL || '').trim();
    const key = (process.env.AI_CATALOG_API_KEY || '').trim();
    if (!url || key.length < 32) return;
    const payload = await this.buildPayload(masterOrderId, event, crmRef);
    if (!payload || isReviewTestPhone(payload.customerPhone)) return;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-ai-catalog-key': key },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) this.logger.warn(`CRM order sync ${event} ${payload.masterOrderNumber} -> HTTP ${res.status}`);
  }
}

@Module({
  providers: [CrmOrderSyncService],
  exports: [CrmOrderSyncService],
})
export class CrmSyncModule {}
