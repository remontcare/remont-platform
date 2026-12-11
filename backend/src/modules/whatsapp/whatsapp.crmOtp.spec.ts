import { Logger } from '@nestjs/common';
import { WhatsappService } from './whatsapp.module';

/** Login OTP through the Remont One CRM endpoint (WhatsApp Cloud API) when CRM_OTP_URL + CRM_OTP_API_KEY are set. */
const ENV_KEYS = ['CRM_OTP_URL', 'CRM_OTP_API_KEY', 'MSG91_AUTH_KEY', 'MSG91_OTP_TEMPLATE_ID', 'NODE_ENV'];

describe('WhatsappService.sendOtp via CRM', () => {
  const saved: Record<string, string | undefined> = {};
  let fetchMock: jest.Mock;
  let logs: string[];

  beforeEach(() => {
    ENV_KEYS.forEach((k) => { saved[k] = process.env[k]; delete process.env[k]; });
    process.env.CRM_OTP_URL = 'https://crm.example/internal/whatsapp/send-otp';
    process.env.CRM_OTP_API_KEY = 'test-key-not-real';
    fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true, message_id: 'wamid.1' }) });
    (global as any).fetch = fetchMock;
    logs = [];
    for (const m of ['log', 'warn', 'error', 'debug'] as const) {
      jest.spyOn(Logger.prototype, m).mockImplementation((msg: any) => { logs.push(String(msg)); });
    }
  });
  afterEach(() => {
    jest.restoreAllMocks();
    ENV_KEYS.forEach((k) => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });
  });

  function makeService() {
    const prisma: any = {
      user: { findUnique: jest.fn().mockResolvedValue({ language: 'EN' }) },
      whatsappLog: {
        create: jest.fn(async ({ data }) => ({ id: 'log1', ...data })),
        update: jest.fn(async () => ({})),
      },
    };
    return { prisma, wa: new WhatsappService(prisma) };
  }

  it('posts 91XXXXXXXXXX + code with X-Internal-Key; code never in the log or WhatsappLog', async () => {
    process.env.MSG91_AUTH_KEY = 'k'; // CRM wins even when MSG91 is configured
    const { prisma, wa } = makeService();

    const res = await wa.sendOtp('+91 90000 00001', '482193');

    expect(res.delivered).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://crm.example/internal/whatsapp/send-otp');
    expect(init.headers['X-Internal-Key']).toBe('test-key-not-real');
    expect(JSON.parse(init.body)).toEqual({ phone: '919000000001', code: '482193' });
    const stored = prisma.whatsappLog.create.mock.calls[0][0].data;
    expect(stored.messageBody).not.toContain('482193');
    expect(stored.templateUsed).toBe('remont_login_otp');
    expect(prisma.whatsappLog.update).not.toHaveBeenCalled();
    expect(logs.join('\n')).not.toContain('482193');
    expect(logs.join('\n')).toContain('****93');
  });

  it('a CRM error (e.g. rate limit) is logged FAILED, not delivered, code masked', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 429, json: async () => ({ ok: false, error: 'rate_limited_phone' }) });
    const { prisma, wa } = makeService();
    expect((await wa.sendOtp('+919000000001', '482193')).delivered).toBe(false);
    expect(prisma.whatsappLog.update).toHaveBeenCalledWith({ where: { id: 'log1' }, data: { status: 'FAILED' } });
    expect(logs.join('\n')).toContain('rate_limited_phone');
    expect(logs.join('\n')).not.toContain('482193');
  });

  it('a network failure is logged FAILED and never throws', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNRESET'));
    const { prisma, wa } = makeService();
    expect((await wa.sendOtp('+919000000001', '482193')).delivered).toBe(false);
    expect(prisma.whatsappLog.update).toHaveBeenCalled();
  });

  it('without the CRM key it falls back to the MSG91 path', async () => {
    delete process.env.CRM_OTP_API_KEY;
    process.env.MSG91_AUTH_KEY = 'k';
    process.env.MSG91_OTP_TEMPLATE_ID = 'login-tpl';
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ type: 'success' }) });
    const { wa } = makeService();
    await wa.sendOtp('+919000000001', '482193');
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.msg91.com/api/v5/flow/');
  });
});
