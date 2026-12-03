import { Prisma } from '@prisma/client';
import { of, lastValueFrom } from 'rxjs';
import { INTERCEPTORS_METADATA } from '@nestjs/common/constants';
import { INTERNAL_CATALOG_FIELDS, PublicCatalogInterceptor, stripInternalCatalogFields } from './public-catalog.interceptor';
import { ServicesController } from './services.module';

const service = (extra: any = {}) => ({
  id: 's1', name: 'Tap Repair', basePrice: new Prisma.Decimal(199), createdAt: new Date('2026-01-01'),
  faqJson: [{ q: 'Q?', a: 'A.' }], variantGroup: { id: 'g1', name: 'Tap' },
  labourCost: new Prisma.Decimal(50), materialCost: new Prisma.Decimal(20), requiredSkills: ['plumbing'],
  hsnSac: '998729', gstOverridePercent: 18, ...extra,
});
const category = () => ({
  id: 'c1', key: 'PLUMBING', name: 'Plumbing', warrantyDays: 30,
  warrantyHoldPercent: 5, partnerGstProfile: 'UNREGISTERED_ONLY', gstSection95Status: null,
  section95Applicable: true, serviceModel: 'PARTNER_MARKETPLACE',
  services: [service()],
  subCategories: [{ id: 'sc1', name: 'Taps', services: [service({ id: 's2' })] }],
});

describe('public catalog never exposes internal fields', () => {
  it('strips them at every depth (category, flat services, sub-category services)', () => {
    const out: any = stripInternalCatalogFields([category()]);
    const json = JSON.stringify(out);
    for (const f of INTERNAL_CATALOG_FIELDS) expect(json).not.toContain(`"${f}"`);
    expect(out[0].services[0].id).toBe('s1');
    expect(out[0].subCategories[0].services[0].id).toBe('s2'); // response shape unchanged for the apps
  });

  it('keeps everything customers use, with Decimals and Dates intact', () => {
    const out: any = stripInternalCatalogFields(category());
    expect(out.warrantyDays).toBe(30);
    expect(out.services[0].basePrice).toBeInstanceOf(Prisma.Decimal);
    expect(JSON.stringify(out.services[0].basePrice)).toBe('"199"');
    expect(out.services[0].createdAt).toBeInstanceOf(Date);
    expect(out.services[0].faqJson).toEqual([{ q: 'Q?', a: 'A.' }]);
    expect(out.services[0].variantGroup).toEqual({ id: 'g1', name: 'Tap' });
  });

  it('does not mutate the source objects (cached catalogue rows stay complete for internal use)', () => {
    const src = category();
    stripInternalCatalogFields(src);
    expect(src.warrantyHoldPercent).toBe(5);
    expect(src.services[0].labourCost).toBeDefined();
  });

  it('handles null / primitives / category-page objects', async () => {
    expect(stripInternalCatalogFields(null)).toBeNull();
    expect(stripInternalCatalogFields('x')).toBe('x');
    const page = await lastValueFrom(new PublicCatalogInterceptor().intercept({} as any, { handle: () => of({ category: category(), services: [service()] }) }));
    expect(JSON.stringify(page)).not.toMatch(/labourCost|warrantyHoldPercent|partnerGstProfile/);
  });

  it('is applied to the whole public /services controller', () => {
    const list = Reflect.getMetadata(INTERCEPTORS_METADATA, ServicesController) || [];
    expect(list).toContain(PublicCatalogInterceptor);
  });
});
