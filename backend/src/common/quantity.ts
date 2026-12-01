import { BadRequestException } from '@nestjs/common';

/**
 * Quantity system — ONE place that decides how a service line's quantity is entered, validated
 * and priced, used by checkout/quote (priceCart), the account cart, the services API and admin.
 *
 *  - MEASUREMENT: the customer types an amount (5000 sq. ft., 125.50 m). Price = rate × amount.
 *  - STEPPER:     Add → − qty + (per visit / piece / hour). Whole numbers only. (default)
 *  - FIXED:       one per booking.
 *
 * Settings live on the Service, with ServiceCategory values as defaults for every service in the
 * category (service wins). Every field is nullable, so services nobody configured resolve to
 * exactly today's behaviour: STEPPER, whole numbers, 1–99. The per-unit rate is the existing
 * service price (basePrice / city price) — there is no second price field.
 *
 * Products never use this: they stay whole-number with stock + maxOrderQuantity limits
 * (validateProductQuantity).
 */

export type QuantityMode = 'MEASUREMENT' | 'STEPPER' | 'FIXED';
export const QUANTITY_MODES: QuantityMode[] = ['MEASUREMENT', 'STEPPER', 'FIXED'];

export const UNIT_TYPES: Record<string, string> = {
  sqft: 'Sq. Ft.',
  sqm: 'Sq. M.',
  meter: 'Meter',
  cm: 'Cm',
  running_feet: 'Running Ft.',
  cubic_feet: 'Cu. Ft.',
  cubic_meter: 'Cu. M.',
  kg: 'Kg',
  liter: 'Litre',
  piece: 'Piece',
  hour: 'Hour',
  visit: 'Visit',
};

/** Largest amount any MEASUREMENT line may carry, whatever the admin sets (typo guard). */
export const MEASUREMENT_HARD_MAX = 1_000_000;
/** What a STEPPER service accepted before this existed (the account cart's MAX_QTY). */
export const STEPPER_DEFAULT_MAX = 99;
/** Products: 1,000+ units only when an admin sets Product.maxOrderQuantity that high. */
export const PRODUCT_DEFAULT_MAX = 999;
export const MAX_DECIMAL_PRECISION = 3;

type Num = number | string | { toString(): string } | null | undefined;
export interface QuantitySettings {
  quantityMode?: string | null;
  unitType?: string | null;
  minQuantity?: Num;
  maxQuantity?: Num;
  allowDecimal?: boolean | null;
  decimalPrecision?: number | null;
  defaultQuantity?: Num;
}

export interface QuantityConfig {
  mode: QuantityMode;
  unitType: string | null;
  unitLabel: string | null;
  minQuantity: number;
  /** Null = no admin limit (clients apply their own UI default; the server caps at the hard max). */
  maxQuantity: number | null;
  allowDecimal: boolean;
  decimalPrecision: number;
  defaultQuantity: number;
}

const num = (v: Num): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v.toString());
  return Number.isFinite(n) ? n : null;
};

/** Service settings → category defaults → today's behaviour. */
export function resolveQuantityConfig(service: QuantitySettings | null | undefined, category?: QuantitySettings | null): QuantityConfig {
  const s = service || {}, c = category || {};
  const pick = <K extends keyof QuantitySettings>(k: K) => (s[k] !== null && s[k] !== undefined && s[k] !== '' ? s[k] : c[k]);
  const rawMode = String(pick('quantityMode') || '').toUpperCase();
  const mode: QuantityMode = (QUANTITY_MODES as string[]).includes(rawMode) ? (rawMode as QuantityMode) : 'STEPPER';
  const unitType = (pick('unitType') as string | null | undefined) || null;
  const measurement = mode === 'MEASUREMENT';
  const allowDecimal = measurement ? (pick('allowDecimal') as boolean | null | undefined) ?? true : false;
  const precision = allowDecimal ? Math.min(MAX_DECIMAL_PRECISION, Math.max(0, Number(pick('decimalPrecision') ?? 2) | 0)) : 0;
  const min = Math.max(measurement ? 0 : 1, num(pick('minQuantity') as Num) ?? 1);
  let max = num(pick('maxQuantity') as Num);
  if (mode === 'FIXED') max = 1;
  if (max !== null && max < min) max = min;
  const def = num(pick('defaultQuantity') as Num) ?? min;
  return {
    mode,
    unitType,
    unitLabel: unitType ? UNIT_TYPES[unitType] || unitType : null,
    minQuantity: mode === 'FIXED' ? 1 : min,
    maxQuantity: max,
    allowDecimal,
    decimalPrecision: precision,
    defaultQuantity: Math.min(Math.max(def, min), max ?? Infinity),
  };
}

const fmt = (n: number) => n.toLocaleString('en-IN', { maximumFractionDigits: MAX_DECIMAL_PRECISION });

/**
 * The validated quantity for a service line, or a 400 explaining what is wrong. `quantity` is what
 * the client sent; it is never trusted for anything but the amount itself.
 */
export function validateServiceQuantity(cfg: QuantityConfig, quantity: unknown, serviceName = 'this service'): number {
  const q = typeof quantity === 'number' ? quantity : Number(quantity);
  const unit = cfg.unitLabel ? ` ${cfg.unitLabel}` : '';
  if (quantity === null || quantity === undefined || quantity === '' || !Number.isFinite(q)) {
    throw new BadRequestException(`Enter a valid quantity for ${serviceName}`);
  }
  if (q <= 0) throw new BadRequestException(`Quantity for ${serviceName} must be more than zero`);
  if (cfg.mode !== 'MEASUREMENT') {
    if (!Number.isInteger(q)) throw new BadRequestException(`Quantity for ${serviceName} must be a whole number`);
  } else {
    const scaled = q * 10 ** cfg.decimalPrecision;
    if (Math.abs(scaled - Math.round(scaled)) > 1e-6) {
      throw new BadRequestException(cfg.decimalPrecision === 0
        ? `Quantity for ${serviceName} must be a whole number${unit}`
        : `Quantity for ${serviceName} can have at most ${cfg.decimalPrecision} decimal places`);
    }
  }
  const max = Math.min(cfg.maxQuantity ?? Infinity, cfg.mode === 'MEASUREMENT' ? MEASUREMENT_HARD_MAX : STEPPER_DEFAULT_MAX);
  if (q < cfg.minQuantity) throw new BadRequestException(`Minimum for ${serviceName} is ${fmt(cfg.minQuantity)}${unit}`);
  if (q > max) throw new BadRequestException(`Maximum for ${serviceName} is ${fmt(max)}${unit}`);
  return cfg.mode === 'MEASUREMENT' ? Number(q.toFixed(cfg.decimalPrecision)) : q;
}

/** Whole units, at least 1, within stock and the product's order limit. */
export function validateProductQuantity(p: { name?: string; stock?: number | null; maxOrderQuantity?: number | null }, quantity: unknown): number {
  const q = typeof quantity === 'number' ? quantity : Number(quantity);
  const name = p.name || 'this product';
  if (!Number.isFinite(q) || !Number.isInteger(q)) throw new BadRequestException(`Quantity for ${name} must be a whole number`);
  if (q < 1) throw new BadRequestException(`Quantity for ${name} must be at least 1`);
  const limit = p.maxOrderQuantity && p.maxOrderQuantity > 0 ? p.maxOrderQuantity : PRODUCT_DEFAULT_MAX;
  if (q > limit) throw new BadRequestException(`You can order at most ${limit} of ${name}`);
  return q;
}

// ── Money: whole paise, never floating-point products ───────────────────────────────────────

/** Rupees → whole paise, half-up (same rounding as billing-engine's round2). */
export const toPaise = (rupees: number) => Math.round((rupees + Number.EPSILON) * 100);

/**
 * rate × quantity in rupees, exact to the paisa: the multiplication is done on integers (paise ×
 * thousandths of a unit) with BigInt, then rounded half-up once — so 5000 × ₹25 = ₹1,25,000.00 and
 * 125.5 × ₹24.99 = ₹3,136.25, with no 0.1 + 0.2 drift. Matches the invoice engine's line math.
 */
export function lineAmount(rate: number, quantity: number): number {
  const paise = BigInt(toPaise(rate));
  const milli = BigInt(Math.round(quantity * 1000));
  const p = paise * milli;
  const rounded = p >= 0n ? (p + 500n) / 1000n : -((-p + 500n) / 1000n);
  return Number(rounded) / 100;
}

/** Admin input check for the quantity fields of a service or category (only the keys present). */
export function assertQuantitySettings(data: Record<string, any>) {
  if (!data) return;
  const bad = (m: string) => { throw new BadRequestException(m); };
  if (data.quantityMode !== undefined && data.quantityMode !== null) {
    data.quantityMode = String(data.quantityMode).toUpperCase();
    if (!(QUANTITY_MODES as string[]).includes(data.quantityMode)) bad(`quantityMode must be one of ${QUANTITY_MODES.join(', ')}`);
  }
  if (data.unitType !== undefined && data.unitType !== null && data.unitType !== '' && !UNIT_TYPES[data.unitType]) {
    bad(`unitType must be one of ${Object.keys(UNIT_TYPES).join(', ')}`);
  }
  if (data.unitType === '') data.unitType = null;
  for (const k of ['minQuantity', 'maxQuantity', 'defaultQuantity']) {
    if (data[k] === '' ) data[k] = null;
    if (data[k] === undefined || data[k] === null) continue;
    const n = Number(data[k]);
    if (!Number.isFinite(n) || n <= 0 || n > MEASUREMENT_HARD_MAX) bad(`${k} must be a number between 0 and ${MEASUREMENT_HARD_MAX}`);
    data[k] = n;
  }
  if (data.minQuantity != null && data.maxQuantity != null && data.maxQuantity < data.minQuantity) bad('maxQuantity cannot be less than minQuantity');
  if (data.decimalPrecision === '') data.decimalPrecision = null;
  if (data.decimalPrecision !== undefined && data.decimalPrecision !== null) {
    const p = Number(data.decimalPrecision);
    if (!Number.isInteger(p) || p < 0 || p > MAX_DECIMAL_PRECISION) bad(`decimalPrecision must be 0–${MAX_DECIMAL_PRECISION}`);
    data.decimalPrecision = p;
  }
  if (data.allowDecimal !== undefined && data.allowDecimal !== null && typeof data.allowDecimal !== 'boolean') bad('allowDecimal must be true or false');
}

/** Admin input check for Product.maxOrderQuantity. */
export function assertProductQuantitySettings(data: Record<string, any>) {
  if (!data || data.maxOrderQuantity === undefined) return;
  if (data.maxOrderQuantity === null || data.maxOrderQuantity === '') { data.maxOrderQuantity = null; return; }
  const n = Number(data.maxOrderQuantity);
  if (!Number.isInteger(n) || n < 1 || n > 100_000) throw new BadRequestException('maxOrderQuantity must be a whole number from 1 to 100000');
  data.maxOrderQuantity = n;
}

/** The fields of QuantitySettings — used for Prisma selects of services/categories. */
export const QUANTITY_FIELDS = {
  quantityMode: true, unitType: true, minQuantity: true, maxQuantity: true, allowDecimal: true, decimalPrecision: true, defaultQuantity: true,
} as const;
