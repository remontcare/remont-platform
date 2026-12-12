import { JwtService } from '@nestjs/jwt';
import { AuthService } from '../modules/auth/auth.module';
import { WhatsappService } from '../modules/whatsapp/whatsapp.module';
import { RoutingService, DispatchService } from '../modules/orders/orders.module';
import { CrmOrderSyncService } from '../modules/crm-sync/crm-sync.module';
import {
  reviewTestConfig, isReviewTestPhone, excludeReviewOrders, REVIEW_TEST_ROUTING, REVIEW_TEST_NAME,
} from './review-account';

const ON = { REVIEW_TEST_PHONE: '9999999999', REVIEW_TEST_OTP: '123456' };
const saved = { ...process.env };
function setEnv(vars: Record<string, string | undefined>) {
  delete process.env.REVIEW_TEST_PHONE; delete process.env.REVIEW_TEST_OTP;
  Object.assign(process.env, vars);
}
afterAll(() => { process.env = saved; });

describe('review login config', () => {
  it('is off unless BOTH vars are set and valid', () => {
    expect(reviewTestConfig({})).toBeNull();
    expect(reviewTestConfig({ REVIEW_TEST_PHONE: '9999999999' })).toBeNull();
    expect(reviewTestConfig({ REVIEW_TEST_OTP: '123456' })).toBeNull();
    expect(reviewTestConfig({ REVIEW_TEST_PHONE: '12345', REVIEW_TEST_OTP: '123456' })).toBeNull();
    expect(reviewTestConfig({ REVIEW_TEST_PHONE: '9999999999', REVIEW_TEST_OTP: '1234' })).toBeNull();
    expect(reviewTestConfig(ON)).toEqual({ phone: '9999999999', otp: '123456' });
  });
  it('matches every spelling of that one number, and nothing else', () => {
    for (const p of ['+919999999999', '919999999999', '9999999999', '+91 99999 99999']) expect(isReviewTestPhone(p, ON)).toBe(true);
    for (const p of ['+919999999998', '+919425442156', '', null]) expect(isReviewTestPhone(p as any, ON)).toBe(false);
    expect(isReviewTestPhone('+919999999999', {})).toBe(false);
  });
  it('order filter is empty when off', () => {
    expect(excludeReviewOrders({})).toEqual({});
    expect(excludeReviewOrders(ON)).toEqual({ customer: { phone: { notIn: ['+919999999999', '919999999999', '9999999999'] } } });
  });
});

// ── send-otp / verify-otp ──
function authSetup() {
  const users: any[] = [];
  const addresses: any[] = [];
  const prisma: any = {
    user: {
      findUnique: async ({ where }: any) => users.find((u) => u.phone === where.phone || u.id === where.id) ?? null,
      upsert: async ({ where, update, create }: any) => {
        let u = users.find((x) => x.phone === where.phone);
        if (u) Object.assign(u, update); else { u = { id: 'u' + (users.length + 1), otpAttempts: 0, ...create }; users.push(u); }
        return u;
      },
      update: async ({ where, data }: any) => { const u = users.find((x) => x.id === where.id); Object.assign(u, data); return u; },
    },
    address: {
      count: async ({ where }: any) => addresses.filter((a) => a.userId === where.userId).length,
      create: async ({ data }: any) => { addresses.push(data); return data; },
    },
    loginHistory: { create: async () => ({}) },
    refreshSession: { create: async () => ({}) },
  };
  const whatsapp = { sendOtp: jest.fn(async () => ({ delivered: true })) };
  const jwt = new JwtService({ secret: 'a', signOptions: { expiresIn: '1h' } });
  process.env.JWT_REFRESH_SECRET = 'r';
  const service = new AuthService(prisma, jwt, whatsapp as any);
  const req: any = { headers: {}, ip: '1.1.1.1' };
  return { service, users, addresses, whatsapp, req };
}

describe('send-otp / verify-otp for the review number', () => {
  beforeEach(() => setEnv(ON));

  it('sends nothing, stores the configured code, creates "Google Reviewer" with a Bhopal address', async () => {
    const { service, users, addresses, whatsapp, req } = authSetup();
    await service.sendOtp({ phone: '+919999999999' } as any, req);
    expect(whatsapp.sendOtp).not.toHaveBeenCalled();
    expect(users[0]).toMatchObject({ otpCode: '123456', name: REVIEW_TEST_NAME, role: 'CUSTOMER' });
    expect(addresses).toHaveLength(1);
    expect(addresses[0]).toMatchObject({ city: 'Bhopal', userId: users[0].id });
  });

  it('verify with the configured code logs in as a customer, even when the partner app asks for SERVICE_VENDOR', async () => {
    const { service, req } = authSetup();
    await service.sendOtp({ phone: '+919999999999', role: 'SERVICE_VENDOR' } as any, req);
    const r: any = await service.verifyOtp({ phone: '+919999999999', otp: '123456', role: 'SERVICE_VENDOR' } as any, req);
    expect(r.accessToken).toBeTruthy();
    expect(r.user.role).toBe('CUSTOMER');
  });

  it('a wrong code is still refused', async () => {
    const { service, req } = authSetup();
    await service.sendOtp({ phone: '+919999999999' } as any, req);
    await expect(service.verifyOtp({ phone: '+919999999999', otp: '654321' } as any, req)).rejects.toThrow('Invalid OTP');
  });

  it('every other number: random OTP on WhatsApp, the review code does not work', async () => {
    const { service, users, whatsapp, req } = authSetup();
    await service.sendOtp({ phone: '+919425442156' } as any, req);
    expect(whatsapp.sendOtp).toHaveBeenCalledTimes(1);
    expect(users[0].name).toBe('New User');
    const code = users[0].otpCode;
    if (code !== '123456') {
      await expect(service.verifyOtp({ phone: '+919425442156', otp: '123456' } as any, req)).rejects.toThrow();
    }
  });

  it('switched off (vars removed): the review number is a normal number again', async () => {
    setEnv({});
    const { service, users, whatsapp, req } = authSetup();
    await service.sendOtp({ phone: '+919999999999' } as any, req);
    expect(whatsapp.sendOtp).toHaveBeenCalledTimes(1);
    expect(users[0].name).toBe('New User');
  });
});

describe('WhatsApp/SMS never go to the review number', () => {
  beforeEach(() => setEnv(ON));
  it('order messages and OTP are skipped before any log row or provider call', async () => {
    const prisma: any = { whatsappLog: { create: jest.fn() }, user: { findUnique: jest.fn() } };
    const fetchSpy = jest.spyOn(global, 'fetch' as any);
    const wa = new WhatsappService(prisma);
    const a: any = await wa.sendPaymentSuccessCustomer('+919999999999', 'RM1', 100);
    const b: any = await wa.sendOtp('+919999999999', '123456');
    expect(a.delivered).toBe(false);
    expect(b.delivered).toBe(false);
    expect(prisma.whatsappLog.create).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe('demo orders never reach a partner or the CRM', () => {
  beforeEach(() => setEnv(ON));
  const order = (phone: string) => ({
    id: 'o1', orderNumber: 'RM1', status: 'CONFIRMED', service: { fulfillmentType: 'DIRECT_PARTNER', category: { key: 'x' } },
    address: { latitude: 23.2, longitude: 77.4 }, customer: { name: 'G', phone },
  });

  it('routing marks it REVIEW_TEST and stops; dispatch offers it to nobody', async () => {
    const update = jest.fn(async () => ({}));
    const prisma: any = { order: { findUnique: jest.fn(async () => order('+919999999999')), update } };
    const dispatch = { dispatch: jest.fn() };
    await new RoutingService(prisma, { emit: jest.fn() } as any, dispatch as any).route('o1');
    expect(update).toHaveBeenCalledWith({ where: { id: 'o1' }, data: { routingDecision: REVIEW_TEST_ROUTING } });
    expect(dispatch.dispatch).not.toHaveBeenCalled();

    const vendorSearch = jest.fn();
    const p2: any = { order: { findUnique: jest.fn(async () => order('+919999999999')) }, serviceVendor: { findMany: vendorSearch }, $queryRaw: vendorSearch };
    expect(await new DispatchService(p2, { emit: jest.fn() } as any).dispatch('o1')).toEqual([]);
    expect(vendorSearch).not.toHaveBeenCalled();
  });

  it('CRM push is skipped for a demo order', async () => {
    process.env.CRM_ORDER_WEBHOOK_URL = 'https://crm.example/hook';
    process.env.AI_CATALOG_API_KEY = 'k'.repeat(40);
    const fetchSpy = jest.spyOn(global, 'fetch' as any).mockResolvedValue({ ok: true } as any);
    const prisma: any = { masterOrder: { findUnique: async () => ({ masterOrderNumber: 'RM1', status: 'CONFIRMED', customer: { name: 'G', phone: '+919999999999' }, childOrders: [] }) } };
    await (new CrmOrderSyncService(prisma) as any).send('mo1', 'order.created');
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    delete process.env.CRM_ORDER_WEBHOOK_URL; delete process.env.AI_CATALOG_API_KEY;
  });
});
