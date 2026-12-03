import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { map } from 'rxjs/operators';

/**
 * Fields that stay inside the business: partner payout holds, partner GST / tax-structure
 * settings, cost components, tax codes and partner skill requirements. Public catalog
 * responses (website, customer app, partner app's customer screens) never carry them; the
 * admin endpoints (/admin/services…) are separate and keep every field.
 */
export const INTERNAL_CATALOG_FIELDS = new Set([
  // ServiceCategory
  'warrantyHoldPercent', 'partnerGstProfile', 'gstSection95Status', 'section95Applicable', 'serviceModel',
  // Service
  'labourCost', 'materialCost', 'requiredSkills', 'hsnSac', 'gstOverridePercent',
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Copy of `value` without the internal fields, at any depth. Dates, Decimals etc. are kept as-is. */
export function stripInternalCatalogFields<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => stripInternalCatalogFields(v)) as unknown as T;
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (INTERNAL_CATALOG_FIELDS.has(k)) continue;
    out[k] = stripInternalCatalogFields(v);
  }
  return out as T;
}

@Injectable()
export class PublicCatalogInterceptor implements NestInterceptor {
  intercept(_ctx: ExecutionContext, next: CallHandler) {
    return next.handle().pipe(map((data) => stripInternalCatalogFields(data)));
  }
}
