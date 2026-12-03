import { UserRole } from '@prisma/client';
import { ROLES_KEY } from '../../common';
import { AdminController, AdminService } from './admin.module';
import { isMasked, isSecretSettingKey, maskSecret } from './integration-secrets';

/**
 * Integration credentials: Super Admin only, masked on read ("••••" + last 4), unchanged when a
 * masked value comes back, never reachable through the general settings endpoints, and every
 * change audit-logged with key names only.
 */
const ROWS = [
  { key: 'razorpay_key_id', value: 'rzp_live_ABCDEFGH1234', group: 'payment' },
  { key: 'razorpay_key_secret', value: 'S3cr3tValueXYZ9876', group: 'payment' },
  { key: 'razorpay_webhook_secret', value: 'short', group: 'payment' },
  { key: 'razorpay_mode', value: 'live', group: 'payment' },
  { key: 'ai_image_generation_cost', value: '5', group: 'ai' },
  { key: 'site_name', value: 'Remont', group: 'general' },
];

function makeService() {
  const rows = ROWS.map((r) => ({ ...r }));
  const prisma: any = {
    siteSetting: {
      findMany: jest.fn(async ({ where }: any = {}) => {
        if (where?.group?.in) return rows.filter((r) => where.group.in.includes(r.group));
        if (where?.group) return rows.filter((r) => r.group === where.group);
        if (where?.key?.in) return rows.filter((r) => where.key.in.includes(r.key));
        return rows;
      }),
      findUnique: jest.fn(async ({ where }: any) => rows.find((r) => r.key === where.key) || null),
      upsert: jest.fn(async ({ where, update }: any) => ({ key: where.key, ...update })),
    },
    auditLog: { create: jest.fn(async () => ({})) },
  };
  const payments: any = { reinitialize: jest.fn(async () => undefined) };
  const config: any = { get: (_k: string, d?: string) => d };
  const svc = new AdminService(prisma, config, payments, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
  return { svc, prisma, payments };
}
const actor = { sub: 'super-1', role: UserRole.SUPER_ADMIN };

describe('integration secrets helpers', () => {
  it('recognises credential keys, not ordinary settings', () => {
    for (const k of ['razorpay_key_secret', 'razorpay_webhook_secret', 'whatsapp_auth_key', 'email_password', 'ai_openai_key', 'phonepe_salt_key'])
      expect(isSecretSettingKey(k)).toBe(true);
    for (const k of ['razorpay_key_id', 'razorpay_mode', 'phonepe_merchant_id', 'ai_image_generation_cost', 'email_host', 'site_name'])
      expect(isSecretSettingKey(k)).toBe(false);
  });
  it('masks to the last 4 characters, and hides short values completely', () => {
    expect(maskSecret('S3cr3tValueXYZ9876')).toBe('••••9876');
    expect(maskSecret('short')).toBe('••••');
    expect(maskSecret('')).toBe('');
    expect(isMasked('••••9876')).toBe(true);
    expect(isMasked('new-secret')).toBe(false);
  });
});

describe('Integrations endpoints', () => {
  it('only SUPER_ADMIN may read or change them (the rest of /admin stays ADMIN + SUPER_ADMIN)', () => {
    const proto = AdminController.prototype as any;
    expect(Reflect.getMetadata(ROLES_KEY, proto.getIntegrations)).toEqual([UserRole.SUPER_ADMIN]);
    expect(Reflect.getMetadata(ROLES_KEY, proto.updateIntegration)).toEqual([UserRole.SUPER_ADMIN]);
    expect(Reflect.getMetadata(ROLES_KEY, AdminController)).toEqual([UserRole.ADMIN, UserRole.SUPER_ADMIN]);
  });

  it('never returns a secret in full', async () => {
    const { svc } = makeService();
    const out: any = await svc.getIntegrations();
    expect(out.payment.razorpay_key_secret).toBe('••••9876');
    expect(out.payment.razorpay_webhook_secret).toBe('••••');
    expect(out.payment.razorpay_key_id).toBe('rzp_live_ABCDEFGH1234'); // public key id stays readable
    expect(out.payment.razorpay_mode).toBe('live');
    expect(JSON.stringify(out)).not.toContain('S3cr3tValueXYZ9876');
  });

  it('a masked value sent back means "keep the saved one"; real changes are saved and audit-logged without values', async () => {
    const { svc, prisma, payments } = makeService();
    await svc.updateIntegration('payment', { razorpay_key_secret: '••••9876', razorpay_mode: 'test', razorpay_webhook_secret: 'brand-new-hook-secret' }, actor);
    const saved = prisma.siteSetting.upsert.mock.calls.map((c: any) => c[0].where.key);
    expect(saved).toEqual(['razorpay_mode', 'razorpay_webhook_secret']);
    expect(payments.reinitialize).toHaveBeenCalled();
    const audit = prisma.auditLog.create.mock.calls[0][0].data;
    expect(audit).toMatchObject({ actorId: 'super-1', action: 'INTEGRATION_UPDATED', targetId: 'payment' });
    expect(audit.metadata).toEqual({ keys: ['razorpay_mode', 'razorpay_webhook_secret'], secretKeys: ['razorpay_webhook_secret'] });
    expect(JSON.stringify(audit)).not.toContain('brand-new-hook-secret');
  });

  it('nothing changed → nothing written, nothing logged', async () => {
    const { svc, prisma } = makeService();
    await svc.updateIntegration('payment', { razorpay_key_secret: '••••9876' }, actor);
    expect(prisma.siteSetting.upsert).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('refuses unknown groups and keys that belong to another settings group', async () => {
    const { svc, prisma } = makeService();
    await expect(svc.updateIntegration('general', { site_name: 'x' }, actor)).rejects.toThrow('Unknown integration group');
    await expect(svc.updateIntegration('payment', { site_name: 'Hacked' }, actor)).rejects.toThrow('Not payment settings: site_name');
    expect(prisma.siteSetting.upsert).not.toHaveBeenCalled();
  });
});

describe('Website Settings endpoints cannot reach integration credentials', () => {
  it('the list leaves them out (ordinary AI pricing settings stay)', async () => {
    const { svc } = makeService();
    const keys = (await svc.getSettings()).map((r: any) => r.key);
    expect(keys).not.toContain('razorpay_key_secret');
    expect(keys).not.toContain('razorpay_webhook_secret');
    expect(keys).toEqual(expect.arrayContaining(['razorpay_key_id', 'ai_image_generation_cost', 'site_name']));
  });

  it('changing one there is refused; ordinary settings still save', async () => {
    const { svc, prisma } = makeService();
    await expect(svc.upsertSetting('razorpay_key_secret', 'x')).rejects.toThrow('Super Admin only');
    await expect(svc.upsertSetting('whatsapp_auth_key', 'x', 'label', 'whatsapp')).rejects.toThrow('Super Admin only');
    await svc.upsertSetting('site_name', 'Remont India');
    expect(prisma.siteSetting.upsert).toHaveBeenCalledTimes(1);
  });
});
