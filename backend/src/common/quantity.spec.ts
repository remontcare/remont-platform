import {
  resolveQuantityConfig, validateServiceQuantity, validateProductQuantity, lineAmount, toPaise,
  assertQuantitySettings, assertProductQuantitySettings, MEASUREMENT_HARD_MAX, PRODUCT_DEFAULT_MAX,
} from './quantity';
import { calculateInvoice } from './billing-engine';

const sqft = { quantityMode: 'MEASUREMENT', unitType: 'sqft', minQuantity: '100.000', maxQuantity: '50000.000' };

describe('resolveQuantityConfig', () => {
  it('a service nobody configured keeps today\'s behaviour: whole-number stepper', () => {
    const c = resolveQuantityConfig({}, null);
    expect(c).toMatchObject({ mode: 'STEPPER', allowDecimal: false, decimalPrecision: 0, minQuantity: 1, maxQuantity: null, unitType: null });
  });

  it('reads Prisma Decimal-like values and labels the unit', () => {
    const c = resolveQuantityConfig(sqft as any);
    expect(c).toMatchObject({ mode: 'MEASUREMENT', unitType: 'sqft', unitLabel: 'Sq. Ft.', minQuantity: 100, maxQuantity: 50000, allowDecimal: true, decimalPrecision: 2, defaultQuantity: 100 });
  });

  it('category values are defaults; the service\'s own value wins', () => {
    const category = { quantityMode: 'MEASUREMENT', unitType: 'sqm', minQuantity: 10, decimalPrecision: 3 };
    expect(resolveQuantityConfig({}, category as any)).toMatchObject({ mode: 'MEASUREMENT', unitType: 'sqm', minQuantity: 10, decimalPrecision: 3 });
    expect(resolveQuantityConfig({ unitType: 'running_feet', minQuantity: 5 } as any, category as any))
      .toMatchObject({ mode: 'MEASUREMENT', unitType: 'running_feet', unitLabel: 'Running Ft.', minQuantity: 5 });
    expect(resolveQuantityConfig({ quantityMode: 'STEPPER' } as any, category as any).mode).toBe('STEPPER');
  });

  it('FIXED is exactly one; an unknown mode falls back to STEPPER', () => {
    expect(resolveQuantityConfig({ quantityMode: 'FIXED' } as any)).toMatchObject({ mode: 'FIXED', minQuantity: 1, maxQuantity: 1 });
    expect(resolveQuantityConfig({ quantityMode: 'BOGUS' } as any).mode).toBe('STEPPER');
  });
});

describe('validateServiceQuantity', () => {
  const m = resolveQuantityConfig(sqft as any);
  const sqm = resolveQuantityConfig({ quantityMode: 'MEASUREMENT', unitType: 'sqm' } as any);

  it('accepts 5000 sq. ft. and 125.50 decimals', () => {
    expect(validateServiceQuantity(m, 5000)).toBe(5000);
    expect(validateServiceQuantity(sqm, 125.5)).toBe(125.5);
    expect(validateServiceQuantity(sqm, '125.50')).toBe(125.5);
  });

  it('enforces the minimum and maximum, with the unit in the message', () => {
    expect(() => validateServiceQuantity(m, 50, 'Waterproofing')).toThrow('Minimum for Waterproofing is 100 Sq. Ft.');
    expect(() => validateServiceQuantity(m, 60000, 'Waterproofing')).toThrow('Maximum for Waterproofing is 50,000 Sq. Ft.');
    expect(() => validateServiceQuantity(sqm, MEASUREMENT_HARD_MAX + 1)).toThrow('Maximum');
  });

  it('rejects zero, negative, non-numeric and over-precise amounts', () => {
    for (const bad of [0, -5, 'abc', NaN, Infinity, null, undefined, '']) {
      expect(() => validateServiceQuantity(sqm, bad)).toThrow();
    }
    expect(() => validateServiceQuantity(sqm, 1.234)).toThrow('at most 2 decimal places');
    const whole = resolveQuantityConfig({ quantityMode: 'MEASUREMENT', unitType: 'sqft', allowDecimal: false } as any);
    expect(() => validateServiceQuantity(whole, 12.5)).toThrow('whole number');
  });

  it('stepper / fixed services take whole numbers within their limits (legacy max 99)', () => {
    const step = resolveQuantityConfig({});
    expect(validateServiceQuantity(step, 3)).toBe(3);
    expect(() => validateServiceQuantity(step, 2.5)).toThrow('whole number');
    expect(() => validateServiceQuantity(step, 100)).toThrow('Maximum');
    expect(() => validateServiceQuantity(resolveQuantityConfig({ quantityMode: 'STEPPER', maxQuantity: 8 } as any), 9)).toThrow('Maximum');
    expect(() => validateServiceQuantity(resolveQuantityConfig({ quantityMode: 'FIXED' } as any), 2)).toThrow('Maximum');
  });
});

describe('validateProductQuantity', () => {
  it('whole numbers only, at least 1', () => {
    expect(validateProductQuantity({ name: 'Hinge' }, 3)).toBe(3);
    expect(() => validateProductQuantity({ name: 'Hinge' }, 2.5)).toThrow('whole number');
    expect(() => validateProductQuantity({ name: 'Hinge' }, 0)).toThrow('at least 1');
    expect(() => validateProductQuantity({ name: 'Hinge' }, -1)).toThrow();
  });

  it('1,000+ units only when the admin allows it', () => {
    expect(validateProductQuantity({ name: 'Screw' }, PRODUCT_DEFAULT_MAX)).toBe(999);
    expect(() => validateProductQuantity({ name: 'Screw' }, 1000)).toThrow('at most 999');
    expect(validateProductQuantity({ name: 'Screw', maxOrderQuantity: 5000 }, 1000)).toBe(1000);
    expect(() => validateProductQuantity({ name: 'Tap', maxOrderQuantity: 5 }, 6)).toThrow('at most 5 of Tap');
  });
});

describe('lineAmount — paise-exact rate × quantity', () => {
  it('5000 sq. ft. × ₹25 = ₹1,25,000', () => expect(lineAmount(25, 5000)).toBe(125000));
  it('125.5 × ₹24.99 = ₹3,136.25 (half-up)', () => expect(lineAmount(24.99, 125.5)).toBe(3136.25));
  it('no floating-point drift', () => {
    expect(lineAmount(0.1, 3)).toBe(0.3);
    expect(lineAmount(33.33, 3)).toBe(99.99);
    expect(lineAmount(299.99, 3)).toBe(899.97); // 299.99 * 3 = 899.9699999999999 in floats
    expect(toPaise(1.005)).toBe(101);
  });
  it('huge amounts stay exact (BigInt)', () => expect(lineAmount(99999.99, MEASUREMENT_HARD_MAX)).toBe(99999990000));
  it('the invoice engine bills a measured line to the same paisa', () => {
    const inv = calculateInvoice({ lines: [{ description: 'Pipeline', qty: 125.5, rate: 24.99, taxRatePercent: 18 }], supplierState: 'Madhya Pradesh', placeOfSupply: 'Madhya Pradesh' } as any);
    expect(inv.lines[0].taxableValue).toBe(lineAmount(24.99, 125.5));
  });
});

describe('admin settings validation', () => {
  it('normalises and accepts valid settings', () => {
    const d: any = { quantityMode: 'measurement', unitType: 'sqft', minQuantity: '100', maxQuantity: 50000, decimalPrecision: '2', allowDecimal: true };
    assertQuantitySettings(d);
    expect(d).toMatchObject({ quantityMode: 'MEASUREMENT', minQuantity: 100, maxQuantity: 50000, decimalPrecision: 2 });
  });
  it('clears blanks to null (back to the category / defaults)', () => {
    const d: any = { unitType: '', minQuantity: '', decimalPrecision: '' };
    assertQuantitySettings(d);
    expect(d).toEqual({ unitType: null, minQuantity: null, decimalPrecision: null });
  });
  it('rejects bad values', () => {
    expect(() => assertQuantitySettings({ quantityMode: 'LITRES' })).toThrow('quantityMode');
    expect(() => assertQuantitySettings({ unitType: 'furlong' })).toThrow('unitType');
    expect(() => assertQuantitySettings({ minQuantity: -1 })).toThrow('minQuantity');
    expect(() => assertQuantitySettings({ minQuantity: 10, maxQuantity: 5 })).toThrow('less than');
    expect(() => assertQuantitySettings({ decimalPrecision: 5 })).toThrow('decimalPrecision');
    expect(() => assertQuantitySettings({ allowDecimal: 'yes' })).toThrow('allowDecimal');
  });
  it('product order limit', () => {
    const d: any = { maxOrderQuantity: '25' };
    assertProductQuantitySettings(d);
    expect(d.maxOrderQuantity).toBe(25);
    expect(() => assertProductQuantitySettings({ maxOrderQuantity: 2.5 })).toThrow();
    expect(() => assertProductQuantitySettings({ maxOrderQuantity: 0 })).toThrow();
    const blank: any = { maxOrderQuantity: '' };
    assertProductQuantitySettings(blank);
    expect(blank.maxOrderQuantity).toBeNull();
  });
});
