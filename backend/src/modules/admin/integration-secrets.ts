/**
 * Integration credentials (payment gateway keys, MSG91 / email / AI keys) live in SiteSetting.
 * Rules:
 *  - Only SUPER_ADMIN sees or changes them (Integrations / Payment Gateways pages).
 *  - They are never sent back in full: "••••" + the last 4 characters (nothing for short values).
 *  - A masked value coming back from a form means "unchanged" and is ignored.
 *  - The general Website Settings endpoints never list or change them.
 */
export const INTEGRATION_GROUPS = ['payment', 'whatsapp', 'sms', 'email', 'ai'];
export const MASK = '••••';

const SECRET_KEY = /(secret|password|passwd|token|api[_-]?key|private|webhook|credential|auth[_-]?key|salt)|(^|_)key$/i;

export function isSecretSettingKey(key: string): boolean {
  return SECRET_KEY.test(String(key || ''));
}

export function maskSecret(value: unknown): string {
  const s = String(value ?? '');
  if (!s) return '';
  return MASK + (s.length > 8 ? s.slice(-4) : '');
}

export function isMasked(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(MASK);
}
