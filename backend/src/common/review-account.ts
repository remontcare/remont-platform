/**
 * Google Play review demo login (store reviewers cannot receive a WhatsApp OTP).
 *
 * Active only while BOTH env vars are set:
 *   REVIEW_TEST_PHONE  10-digit Indian mobile number, e.g. 9999999999
 *   REVIEW_TEST_OTP    6 digits, e.g. 123456
 * Remove either one and the number behaves like any other again.
 *
 * For that one number:
 *  - send-otp sends nothing (no WhatsApp/SMS cost) and stores REVIEW_TEST_OTP as the code, so the
 *    normal verify-otp path (expiry, attempt limit) logs in unchanged. Every other number is untouched.
 *  - the account is a CUSTOMER named "Google Reviewer" with a demo address in Bhopal; it can never be
 *    raised to partner/seller.
 *  - no WhatsApp/SMS is ever sent to it (the number may belong to a real person).
 *  - its orders are demo orders: never routed, offered or assigned to a partner, never shown to a
 *    seller, never sent to the CRM.
 */
export const REVIEW_TEST_ROUTING = 'REVIEW_TEST';
export const REVIEW_TEST_NAME = 'Google Reviewer';

export const REVIEW_DEMO_ADDRESS = {
  label: 'Home (demo)',
  fullAddress: 'Demo address, MP Nagar Zone 1',
  area: 'MP Nagar',
  landmark: 'Near DB Mall',
  city: 'Bhopal',
  state: 'Madhya Pradesh',
  country: 'India',
  pincode: '462011',
  latitude: 23.2332,
  longitude: 77.4343,
  locationSource: 'MANUAL',
  isDefault: true,
};

function national(phone: string | null | undefined): string {
  const d = String(phone || '').replace(/\D/g, '');
  return d.length === 12 && d.startsWith('91') ? d.slice(2) : d;
}

/** The configured review login, or null when it is switched off (either var missing or invalid). */
export function reviewTestConfig(env: Record<string, string | undefined> = process.env): { phone: string; otp: string } | null {
  const n = national(env.REVIEW_TEST_PHONE);
  const otp = String(env.REVIEW_TEST_OTP || '').trim();
  if (!/^[6-9]\d{9}$/.test(n) || !/^\d{6}$/.test(otp)) return null;
  return { phone: n, otp };
}

/** Whether this phone (any of +91XXXXXXXXXX / 91XXXXXXXXXX / XXXXXXXXXX) is the review login. */
export function isReviewTestPhone(phone: string | null | undefined, env: Record<string, string | undefined> = process.env): boolean {
  const cfg = reviewTestConfig(env);
  return !!cfg && national(phone) === cfg.phone;
}

/** The spellings the review number may be stored under (for DB filters). */
export function reviewPhoneVariants(env: Record<string, string | undefined> = process.env): string[] {
  const cfg = reviewTestConfig(env);
  return cfg ? [`+91${cfg.phone}`, `91${cfg.phone}`, cfg.phone] : [];
}

/** Prisma `where` fragment for Order: leaves out the review account's demo orders ({} when off). */
export function excludeReviewOrders(env: Record<string, string | undefined> = process.env): Record<string, any> {
  const phones = reviewPhoneVariants(env);
  return phones.length ? { customer: { phone: { notIn: phones } } } : {};
}

/** Whether an Order belongs to the review account (false when the review login is off). */
export async function isReviewOrder(prisma: any, orderId: string): Promise<boolean> {
  if (!reviewTestConfig()) return false;
  const o = await prisma.order.findUnique({ where: { id: orderId }, select: { customer: { select: { phone: true } } } });
  return isReviewTestPhone(o?.customer?.phone);
}

/** Whether a customer (User id) is the review account. */
export async function isReviewCustomer(prisma: any, userId: string | null | undefined): Promise<boolean> {
  if (!userId || !reviewTestConfig()) return false;
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { phone: true } });
  return isReviewTestPhone(u?.phone);
}
