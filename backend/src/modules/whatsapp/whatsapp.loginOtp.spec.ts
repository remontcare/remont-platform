import { WhatsappService } from './whatsapp.module';

/** Login OTP: sent through the MSG91 flow template with the code in ##remontloginotp##, never stored in WhatsappLog. */
const ENV_KEYS = ['MSG91_AUTH_KEY', 'MSG91_OTP_TEMPLATE_ID', 'MSG91_TEMPLATE_ID', 'MSG91_OTP_VAR', 'NODE_ENV'];

describe('WhatsappService.sendOtp (login)', () => {
  const saved: Record<string, string | undefined> = {};
  let fetchMock: jest.Mock;

  beforeEach(() => {
    ENV_KEYS.forEach((k) => { saved[k] = process.env[k]; delete process.env[k]; });
    fetchMock = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ type: 'success' }) });
    (global as any).fetch = fetchMock;
  });
  afterEach(() => {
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

  it('sends the code as ##remontloginotp## (plus otp/message) to the OTP template and masks it in the log', async () => {
    process.env.MSG91_AUTH_KEY = 'k';
    process.env.MSG91_OTP_TEMPLATE_ID = 'login-tpl';
    const { prisma, wa } = makeService();

    const res = await wa.sendOtp('+919000000001', '482193');

    expect(res.delivered).toBe(true);
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.template_id).toBe('login-tpl');
    expect(sent.recipients[0]).toMatchObject({ mobiles: '919000000001', remontloginotp: '482193', otp: '482193' });
    expect(sent.recipients[0].message).toContain('482193');
    const stored = prisma.whatsappLog.create.mock.calls[0][0].data.messageBody;
    expect(stored).not.toContain('482193');
    expect(stored).toContain('****');
  });

  it('MSG91_OTP_VAR renames the variable', async () => {
    process.env.MSG91_AUTH_KEY = 'k';
    process.env.MSG91_OTP_TEMPLATE_ID = 'login-tpl';
    process.env.MSG91_OTP_VAR = 'code';
    const { wa } = makeService();
    await wa.sendOtp('+919000000001', '111222');
    const r = JSON.parse(fetchMock.mock.calls[0][1].body).recipients[0];
    expect(r.code).toBe('111222');
    expect(r.remontloginotp).toBeUndefined();
  });

  it('a rejected send is logged FAILED and reported not delivered', async () => {
    process.env.MSG91_AUTH_KEY = 'k';
    process.env.MSG91_OTP_TEMPLATE_ID = 'login-tpl';
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ type: 'error', message: 'bad template' }) });
    const { prisma, wa } = makeService();
    expect((await wa.sendOtp('+919000000001', '482193')).delivered).toBe(false);
    expect(prisma.whatsappLog.update).toHaveBeenCalledWith({ where: { id: 'log1' }, data: { status: 'FAILED' } });
  });
});
