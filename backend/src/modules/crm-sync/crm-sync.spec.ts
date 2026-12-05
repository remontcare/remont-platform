import { CrmOrderSyncService, effectiveStatus } from './crm-sync.module';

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
});
