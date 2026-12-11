import { CrmOrderSyncService, cancelledBy, effectiveStatus, jobsOf } from './crm-sync.module';
import { partnerCodeOf } from '../../common/order-view';

const KEY = 'test-ai-catalog-key-0123456789abcdef0123'; // not a real secret
const REF = 'b'.repeat(32);

function order(over: Record<string, any> = {}) {
  return {
    id: 'mo1', masterOrderNumber: 'RM260925001', channel: 'WHATSAPP', status: 'PENDING_PAYMENT',
    paymentStatus: 'PENDING', paymentMethod: 'ONLINE', totalAmount: '588.82', guestName: 'Rahul',
    guestPhone: '+919812345678', snapshotCity: 'Bhopal', customer: { name: 'Rahul', phone: '+919812345678' },
    childOrders: [
      { service: { id: 'svcacservice1', name: 'AC Service' }, items: [] },
      { service: null, items: [{ productId: 'prodabcdefgh1', quantity: 2, product: { name: 'Havells Fan' } }] },
    ],
    ...over,
  };
}

function make(mo: any) {
  const prisma = { masterOrder: { findUnique: jest.fn(async () => mo) } };
  return new CrmOrderSyncService(prisma as any);
}

describe('CrmOrderSyncService', () => {
  const OLD = { ...process.env };
  const realFetch = global.fetch;
  afterEach(() => { process.env = { ...OLD }; global.fetch = realFetch; });

  it('builds the real order: number, status, total, customer and items', async () => {
    const p = await make(order()).buildPayload('mo1', 'order.created', REF);
    expect(p).toMatchObject({
      event: 'order.created', crmRef: REF, masterOrderNumber: 'RM260925001', status: 'PENDING_PAYMENT',
      paymentStatus: 'PENDING', totalAmount: 588.82, customerPhone: '+919812345678', city: 'Bhopal',
      items: [{ type: 'service', id: 'svcacservice1', name: 'AC Service', quantity: 1 },
              { type: 'product', id: 'prodabcdefgh1', name: 'Havells Fan', quantity: 2 }],
    });
  });

  it('sends every order (website, app, WhatsApp), with crmRef only from a CRM link', async () => {
    const p = await make(order({ channel: 'WEBSITE' })).buildPayload('mo1', 'order.paid');
    expect(p).toMatchObject({ event: 'order.paid', crmRef: null, channel: 'WEBSITE', masterOrderNumber: 'RM260925001' });
    expect(await make(null).buildPayload('missing', 'order.paid')).toBeNull();
  });

  it('effective status comes from the jobs (the master stays CONFIRMED on the website)', () => {
    expect(effectiveStatus('CONFIRMED', [{ status: 'CONFIRMED' }])).toBe('CONFIRMED');
    expect(effectiveStatus('CONFIRMED', [{ status: 'VENDOR_EN_ROUTE' }, { status: 'CONFIRMED' }])).toBe('IN_PROGRESS');
    expect(effectiveStatus('CONFIRMED', [{ status: 'INVOICED' }, { status: 'CANCELLED' }])).toBe('COMPLETED');
    expect(effectiveStatus('CONFIRMED', [{ status: 'CANCELLED' }, { status: 'CANCELLED' }])).toBe('CANCELLED');
    expect(effectiveStatus('CONFIRMED', [{ status: 'REFUNDED' }])).toBe('REFUNDED');
    expect(effectiveStatus('CANCELLED', [{ status: 'CONFIRMED' }])).toBe('CANCELLED');
    expect(effectiveStatus('PENDING_PAYMENT', [{ status: 'PENDING_PAYMENT' }])).toBe('PENDING_PAYMENT');
    expect(effectiveStatus(null, [{ status: 'COMPLETED' }])).toBe('COMPLETED');
  });

  it('amount = live jobs (extra work counted, cancelled jobs not), else the order total', async () => {
    const p = await make(order({ childOrders: [
      { status: 'COMPLETED', totalAmount: '500.00', service: { id: 'svcacservice1', name: 'AC Service' }, items: [] },
      { status: 'CANCELLED', totalAmount: '300.00', service: { id: 'svcplumbing01', name: 'Tap fix' }, items: [] },
    ] })).buildPayload('mo1', 'order.updated');
    expect(p).toMatchObject({ status: 'COMPLETED', totalAmount: 500 });
    expect((await make(order()).buildPayload('mo1', 'order.updated'))!.totalAmount).toBe(588.82);
  });

  it('listChanged: master orders whose jobs changed + stand-alone orders, oldest first, with nextSince', async () => {
    const t = (m: number) => new Date(Date.UTC(2026, 11, 5, 10, m));
    const mo = order({ id: 'mo1', createdAt: t(0), updatedAt: t(1),
      childOrders: [{ status: 'VENDOR_ASSIGNED', totalAmount: '588.82', updatedAt: t(9), service: null, items: [] }] });
    const lone = { id: 'o2', orderNumber: 'ORD-OLD-1', status: 'COMPLETED', paymentStatus: 'PAID', paymentMethod: 'COD',
      totalAmount: '999', guestName: null, guestPhone: null, customer: { name: 'Asha', phone: '+919800000000' },
      snapshotCity: 'Bhopal', service: { id: 'svcpaint00001', name: 'Painting' }, items: [], createdAt: t(0), updatedAt: t(5) };
    const prisma = {
      masterOrder: { findMany: jest.fn(async (a: any) => (a.include ? [mo] : [])) },
      order: { findMany: jest.fn(async (a: any) => (a.include ? [lone]
        : [{ id: 'c1', masterOrderId: 'mo1', updatedAt: t(9) }, { id: 'o2', masterOrderId: null, updatedAt: t(5) }])) },
    };
    const out = await new CrmOrderSyncService(prisma as any).listChanged(t(0), 50);
    expect(out.orders.map((o) => [o.masterOrderNumber, o.status, o.event])).toEqual([
      ['ORD-OLD-1', 'COMPLETED', 'order.updated'], ['RM260925001', 'IN_PROGRESS', 'order.updated']]);
    expect(out.hasMore).toBe(false);
    expect(out.nextSince).toBe(t(9).toISOString());
  });

  it('posts with the shared key, and is off without a URL', async () => {
    process.env.AI_CATALOG_API_KEY = KEY;
    const calls: any[] = [];
    global.fetch = jest.fn(async (url: any, init: any) => { calls.push({ url, init }); return { ok: true } as any; }) as any;

    delete process.env.CRM_ORDER_WEBHOOK_URL;
    await (make(order()) as any).send('mo1', 'order.paid');
    expect(calls).toHaveLength(0);

    process.env.CRM_ORDER_WEBHOOK_URL = 'https://crm.example/integrations/website/orders';
    await (make(order()) as any).send('mo1', 'order.paid');
    expect(calls[0].url).toBe('https://crm.example/integrations/website/orders');
    expect(calls[0].init.headers['x-ai-catalog-key']).toBe(KEY);
    expect(JSON.parse(calls[0].init.body).event).toBe('order.paid');
  });

  it('a CRM outage never throws into checkout/payment', async () => {
    process.env.AI_CATALOG_API_KEY = KEY;
    process.env.CRM_ORDER_WEBHOOK_URL = 'https://crm.example/x';
    global.fetch = jest.fn(async () => { throw new Error('ECONNREFUSED'); }) as any;
    expect(() => make(order()).notify('mo1', 'order.paid')).not.toThrow();
    await new Promise((r) => setTimeout(r, 10));
  });

  describe('job trail (partner, progress, who cancelled and why)', () => {
    const t = (status: string, actorRole: string | null, actorId: string | null, note: string | null, at: string) =>
      ({ status, actorRole, actorId, note, createdAt: new Date(at) });

    it('sends partner code + name, hand-over time, progress and give-backs', () => {
      const [j] = jobsOf([{
        orderNumber: 'OR1', type: 'SERVICE', status: 'STARTED', vendorId: 'ckvendor000000abcd1234',
        vendor: { fullName: 'Ravi Kumar', businessName: 'Ravi AC Works' }, totalAmount: '1499.50',
        startedAt: new Date('2026-12-10T06:00:00Z'),
        timeline: [t('VENDOR_ASSIGNED', 'SERVICE_VENDOR', 'v1', null, '2026-12-10T04:00:00Z'),
                   t('PARTNER_REJECTED', 'SERVICE_VENDOR', 'v1', 'Too far', '2026-12-10T04:30:00Z'),
                   t('VENDOR_ASSIGNED', 'SERVICE_VENDOR', 'v2', null, '2026-12-10T05:00:00Z')],
      }]);
      expect(j).toMatchObject({
        jobNo: 'OR1', status: 'STARTED', partnerCode: partnerCodeOf('ckvendor000000abcd1234'),
        partnerName: 'Ravi AC Works', assignedAt: '2026-12-10T05:00:00.000Z', startedAt: '2026-12-10T06:00:00.000Z',
        partnerRejections: 1, lastRejectReason: 'Too far', amount: 1499.5, cancelledBy: null,
      });
      expect(JSON.stringify(j)).not.toMatch(/phone/i);
    });

    it('who cancelled comes from the timeline role', () => {
      const job = (role: string, actorId: string | null, reason = 'x') => ({
        status: 'CANCELLED', cancelReason: reason, timeline: [t('CANCELLED', role, actorId, reason, '2026-12-10T04:00:00Z')] });
      expect(cancelledBy(job('CUSTOMER', 'u1'))).toBe('CUSTOMER');
      expect(cancelledBy(job('SERVICE_VENDOR', 'v1'))).toBe('PARTNER');
      expect(cancelledBy(job('ADMIN', 'a1'))).toBe('ADMIN');
      expect(cancelledBy(job('SUPER_ADMIN', 'a1'))).toBe('ADMIN');
      expect(cancelledBy(job('ADMIN', null))).toBe('SYSTEM');               // stock-hold auto-cancel
    });

    it('old rows without a timeline fall back to the reason text, else unknown', () => {
      expect(cancelledBy({ status: 'CANCELLED', cancelReason: 'Admin: duplicate', timeline: [] })).toBe('ADMIN');
      expect(cancelledBy({ status: 'CANCELLED', cancelReason: 'Payment not completed in time — reserved stock released' }))
        .toBe('SYSTEM');
      expect(cancelledBy({ status: 'CANCELLED', cancelReason: 'changed my mind' })).toBeNull();
      expect(cancelledBy({ status: 'COMPLETED', timeline: [] })).toBeNull();
    });

    it('a job with no partner sends no partner and no hand-over time; at most 50 jobs', () => {
      const [j] = jobsOf([{ orderNumber: 'OR2', status: 'CONFIRMED', vendorId: null, totalAmount: null,
        timeline: [t('VENDOR_ASSIGNED', 'SERVICE_VENDOR', 'v1', null, '2026-12-10T04:00:00Z')] }]);
      expect(j).toMatchObject({ partnerCode: null, partnerName: null, assignedAt: null, amount: 0 });
      expect(jobsOf(Array.from({ length: 60 }, (_, i) => ({ orderNumber: `J${i}`, status: 'CONFIRMED' })))).toHaveLength(50);
    });

    it('the payload carries the jobs', async () => {
      const p: any = await make(order({ childOrders: [{ orderNumber: 'OR9', status: 'CONFIRMED', service: null, items: [] }] }))
        .buildPayload('mo1', 'order.updated');
      expect(p.jobs).toEqual([expect.objectContaining({ jobNo: 'OR9', status: 'CONFIRMED' })]);
    });
  });
});
