import {
  Module, Injectable, Controller, Get, Post, Patch, Body, Param, Query, UseGuards,
  NotFoundException, ForbiddenException, BadRequestException, Logger, Optional,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { MediaEntityType, UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.module';
import { JwtAuthGuard, RolesGuard, Roles, Public, CurrentUser, JwtPayload, slugify } from '../../common';
import { MediaModule } from '../media/media.module';
import { MediaService } from '../media/media.service';
import { assertNoNewInlineImages } from '../media/media.policy';
import { SERVICE_TO_PRODUCT_CATEGORIES } from '../catalog-relations/order-suggestions';

/**
 * Product Coverage rule for one city (see ProductsService.list()): 'CITY' = sold here
 * specifically, 'PAN_INDIA' = sold everywhere incl. here, null = not sold in this city.
 * Shared with the order "You may also need" suggestions so both apply the same rule.
 */
export function productCityReach(
  p: { coverageType?: string | null; vendor?: { city?: string | null } | null },
  assignment: { isActive: boolean } | undefined,
  cityNameLower: string,
): 'CITY' | 'PAN_INDIA' | null {
  if (p.coverageType === 'STORE_PICKUP') {
    return (p.vendor?.city || '').trim().toLowerCase() === cityNameLower ? 'CITY' : null; // hidden everywhere else
  }
  if (p.coverageType === 'SELECTED_CITIES' || p.coverageType === 'ZONES') {
    return assignment?.isActive ? 'CITY' : null; // hidden unless explicitly assigned
  }
  // PAN_INDIA
  if (assignment && !assignment.isActive) return null; // explicitly opted out for this city
  return 'PAN_INDIA';
}

// Seller create/update bodies are passed to Prisma, so anything left in them is written.
// System-managed counters/ids must never be seller-set (fake rating/reviewCount/views), and
// relation keys must never get through at all: a nested write such as
// `vendor: { connect: { id } }` reassigns the product despite the vendorId strip,
// `category: { update: {...} }` edits a GLOBAL category, `reviews: { create: [...] }` fakes
// reviews. Every legitimate client field (seller.html's full form, the app) is a scalar
// column and is unaffected.
const SELLER_PROTECTED_PRODUCT_FIELDS = [
  'id', 'vendorId', 'slug', 'views', 'rating', 'reviewCount', 'aiGeneratedDesc', 'aiEnhancedImgs', 'createdAt', 'updatedAt',
  'vendor', 'category', 'orderItems', 'cityProducts', 'reviews', 'inventory', 'zones', 'locationInventory',
  'aiFeatureUsages', 'warrantyCases', 'productFeeRules',
  // Variant listings are admin-managed (catalog-variants module validates them).
  'variantGroupId', 'variantOptions', 'variantSortOrder', 'variantGroup',
  // How many units one order may carry is an admin decision (see common/quantity.ts).
  'maxOrderQuantity',
];

// The parent listing a product belongs to (see CatalogVariantGroup), for grouping on the website.
const VARIANT_GROUP_PUBLIC = { select: { id: true, name: true, optionNames: true, isActive: true, description: true, images: true } } as const;
function stripSellerProtectedProductFields(data: any): any {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new BadRequestException('Invalid product payload');
  const out: Record<string, any> = { ...data };
  for (const k of SELLER_PROTECTED_PRODUCT_FIELDS) delete out[k];
  if (out.images !== undefined) {
    // Uploaded images are hosted http(s) URLs (or a legacy /api/uploads path / legacy inline
    // image, which assertNoNewInlineImages governs) — never javascript:/file:/other schemes.
    if (!Array.isArray(out.images) || out.images.some((u: unknown) => typeof u !== 'string'
      || !(/^https?:\/\//i.test(u) || u.startsWith('/api/uploads/') || /^data:image\//i.test(u)))) {
      throw new BadRequestException('images must be a list of uploaded image URLs');
    }
  }
  return out;
}

@Injectable()
export class ProductsService {
  private readonly logger = new Logger(ProductsService.name);
  constructor(private prisma: PrismaService, @Optional() private media?: MediaService) {}

  async list(opts: { category?: string; vendor?: string; q?: string; city?: string; limit?: number }) {
    const products = await this.prisma.product.findMany({
      where: {
        isActive: true,
        ...(opts.category ? { category: { key: opts.category } } : {}),
        ...(opts.vendor ? { vendorId: opts.vendor } : {}),
        ...(opts.q ? {
          OR: [
            { name: { contains: opts.q, mode: 'insensitive' } },
            { brand: { contains: opts.q, mode: 'insensitive' } },
            { description: { contains: opts.q, mode: 'insensitive' } },
          ],
        } : {}),
      },
      include: { category: true, vendor: { select: { businessName: true, rating: true, city: true } }, variantGroup: VARIANT_GROUP_PUBLIC },
      orderBy: { createdAt: 'desc' },
      take: opts.limit || 50,
    });

    // Product Coverage filtering — no city given means "browse everything" (unchanged from
    // before this feature). With a city given, apply the coverage rule per product:
    //  - PAN_INDIA: visible everywhere unless explicitly opted out for this city
    //    (CityProduct.isActive === false) — this is exactly the old behavior, so every
    //    pre-existing product (all default to PAN_INDIA) keeps working unchanged.
    //  - SELECTED_CITIES / ZONES: visible only where explicitly opted in
    //    (CityProduct row exists with isActive === true). ZONES has no pincode/area
    //    enforcement yet, so it's treated the same as SELECTED_CITIES for now.
    //  - STORE_PICKUP: visible only in the seller's own city.
    // Priority: city-specific matches first, then Pan India, matching the "customer's
    // city over Pan India" ordering requirement.
    if (!opts.city) return products;

    const city = await this.prisma.city.findUnique({ where: { name: opts.city } });
    if (!city) return products; // unresolvable city text — don't filter, same as before

    const assignments = await this.prisma.cityProduct.findMany({
      where: { cityId: city.id, productId: { in: products.map((p) => p.id) } },
    });
    const assignmentByProduct = new Map(assignments.map((a) => [a.productId, a]));
    const cityNameLower = city.name.trim().toLowerCase();

    const citySpecific: typeof products = [];
    const panIndia: typeof products = [];
    for (const p of products) {
      const reach = productCityReach(p, assignmentByProduct.get(p.id), cityNameLower);
      if (reach === 'CITY') citySpecific.push(p);
      else if (reach === 'PAN_INDIA') panIndia.push(p);
    }
    return [...citySpecific, ...panIndia];
  }

  // Shared by create()/update() (seller-facing here) and admin.module.ts's product CRUD —
  // replaces the product's SELECTED_CITIES/ZONES city assignment with exactly the given
  // list, so "Edit Coverage Anytime" is a clean full replace, not an accumulating one.
  async syncCityCoverage(productId: string, cityIds: string[]) {
    const existing = await this.prisma.cityProduct.findMany({ where: { productId } });
    const desired = new Set(cityIds);
    for (const e of existing) {
      if (!desired.has(e.cityId) && e.isActive) {
        await this.prisma.cityProduct.update({ where: { id: e.id }, data: { isActive: false } });
      }
    }
    for (const cityId of cityIds) {
      await this.prisma.cityProduct.upsert({
        where: { cityId_productId: { cityId, productId } },
        create: { cityId, productId, isActive: true },
        update: { isActive: true },
      });
    }
  }

  /**
   * One query for the homepage's "top N products per category" strip instead of a separate
   * request per category (was firing 20+ parallel /products?category= calls on page load).
   */
  async listGroupedByCategories(categoryKeys: string[], limitPerCategory: number) {
    // The keys are SERVICE category keys (the homepage asks "products for Plumbing / AC …").
    // Each one gets only products from the product categories linked to it — same key, or the
    // service↔product category bridge (SERVICE_TO_PRODUCT_CATEGORIES, also used for suggestions
    // and the bundle offer). A service category with no linked products gets an empty list,
    // never random products.
    const lc = (k: unknown) => String(k || '').toLowerCase();
    const [svcCats, prodCats] = await Promise.all([
      this.prisma.serviceCategory.findMany({ where: { key: { in: categoryKeys } }, select: { key: true, slug: true } }),
      this.prisma.productCategory.findMany({ where: { isActive: true }, select: { id: true, key: true } }),
    ]);
    const linked = new Map<string, Set<string>>();
    for (const key of categoryKeys) {
      const slug = svcCats.find((c) => c.key === key)?.slug;
      const names = new Set([lc(key), ...(SERVICE_TO_PRODUCT_CATEGORIES[lc(slug)] || []), ...(SERVICE_TO_PRODUCT_CATEGORIES[lc(key)] || [])]);
      linked.set(key, new Set(prodCats.filter((pc) => names.has(lc(pc.key))).map((pc) => pc.id)));
    }
    const allIds = Array.from(new Set(Array.from(linked.values()).flatMap((s) => Array.from(s))));
    const products = allIds.length ? await this.prisma.product.findMany({
      where: { isActive: true, categoryId: { in: allIds } },
      include: { category: true, vendor: { select: { businessName: true, rating: true } }, variantGroup: VARIANT_GROUP_PUBLIC },
      orderBy: { createdAt: 'desc' },
    }) : [];

    const grouped: Record<string, typeof products> = {};
    for (const key of categoryKeys) {
      const ids = linked.get(key)!;
      grouped[key] = products.filter((p) => ids.has(p.categoryId)).slice(0, limitPerCategory);
    }
    return grouped;
  }

  // Public read of active product categories — needed for any category picker (seller
  // product form today; a customer-facing product catalog later) without requiring ADMIN.
  // Full CRUD stays admin-only (admin.module.ts) since it directly gates checkout mapping.
  async listCategories() {
    return this.prisma.productCategory.findMany({
      where: { isActive: true },
      orderBy: { sortOrder: 'asc' },
      select: { id: true, key: true, name: true, icon: true },
    });
  }

  async getBySlug(slug: string) {
    const product = await this.prisma.product.findUnique({
      where: { slug },
      // Public route: the seller's name only, never their bank, Aadhaar or PAN fields.
      include: { category: true, vendor: { select: { id: true, businessName: true } }, variantGroup: VARIANT_GROUP_PUBLIC },
    });
    if (!product) throw new NotFoundException('Product not found');
    this.prisma.product.update({ where: { id: product.id }, data: { views: { increment: 1 } } }).catch(() => undefined);
    return product;
  }

  async create(userId: string, body: any) {
    const data = stripSellerProtectedProductFields(body);
    const vendor = await this.prisma.productVendor.findUnique({ where: { userId } });
    if (!vendor) throw new ForbiddenException('Not a product vendor');
    if (vendor.status !== 'ACTIVE') {
      throw new ForbiddenException('Your seller account is not approved to publish products');
    }

    // New product images must be uploaded through the media pipeline and referenced by URL.
    assertNoNewInlineImages(data.images);

    const slug = slugify(`${data.name}-${Date.now()}`);
    const sku = data.sku || `RMNT-${Date.now()}`;
    // cityIds isn't a Product column — it drives CityProduct rows via syncCityCoverage below.
    const { cityIds, ...productData } = data;

    const product = await this.prisma.product.create({
      data: { ...productData, slug, sku, vendorId: vendor.id, aiGeneratedDesc: null, aiEnhancedImgs: [] },
    });

    if ((data.coverageType === 'SELECTED_CITIES' || data.coverageType === 'ZONES') && Array.isArray(cityIds)) {
      await this.syncCityCoverage(product.id, cityIds);
    }
    if (Array.isArray(data.images)) {
      await this.media?.linkByUrls({ entityType: MediaEntityType.PRODUCT, entityId: product.id, urls: product.images, actor: { id: userId, role: UserRole.PRODUCT_VENDOR } });
    }

    // No automatic description: a templated text used to be saved here for every product ("full
    // warranty and free installation by Remont's verified technicians") — a claim that is not true
    // for every product. The seller's own description is the only one shown.

    return product;
  }

  async update(userId: string, id: string, body: any) {
    const data = stripSellerProtectedProductFields(body);
    const vendor = await this.prisma.productVendor.findUnique({ where: { userId } });
    if (!vendor) throw new ForbiddenException('Not a vendor');
    if (vendor.status !== 'ACTIVE') {
      throw new ForbiddenException('Your seller account is not approved to update products');
    }
    const existing = await this.prisma.product.findUnique({ where: { id } });
    if (!existing || existing.vendorId !== vendor.id) throw new ForbiddenException();
    // Legacy base64 images already on the product may be sent back unchanged; new ones may not.
    if (data.images !== undefined) assertNoNewInlineImages(data.images, existing.images);
    // Strip vendorId (a seller must never reassign their own product to a different vendor
    // via PATCH) and cityIds (not a Product column — see syncCityCoverage below).
    const { vendorId, cityIds, ...safeData } = data;
    const updated = await this.prisma.product.update({ where: { id }, data: safeData });

    if ((data.coverageType === 'SELECTED_CITIES' || data.coverageType === 'ZONES') && Array.isArray(cityIds)) {
      await this.syncCityCoverage(id, cityIds);
    }
    if (data.images !== undefined) {
      await this.media?.linkByUrls({ entityType: MediaEntityType.PRODUCT, entityId: id, urls: updated.images, actor: { id: userId, role: UserRole.PRODUCT_VENDOR } });
    }
    return updated;
  }

  async myProducts(userId: string) {
    const vendor = await this.prisma.productVendor.findUnique({ where: { userId } });
    if (!vendor) throw new ForbiddenException();
    return this.prisma.product.findMany({
      where: { vendorId: vendor.id },
      include: {
        category: true,
        cityProducts: { where: { isActive: true }, select: { cityId: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

}

@ApiTags('Products')
@Controller('products')
export class ProductsController {
  constructor(private products: ProductsService) {}

  @Public() @Get()
  list(
    @Query('category') category?: string,
    @Query('vendor') vendor?: string,
    @Query('q') q?: string,
    @Query('city') city?: string,
    @Query('limit') limit?: number,
  ) { return this.products.list({ category, vendor, q, city, limit }); }

  // Must come before @Get(':slug') — same path depth, would otherwise be swallowed as a slug.
  @Public() @Get('by-categories')
  byCategories(
    @Query('categories') categories?: string,
    @Query('limitPerCategory') limitPerCategory?: number,
  ) {
    const keys = (categories || '').split(',').map((k) => k.trim()).filter(Boolean);
    return this.products.listGroupedByCategories(keys, Number(limitPerCategory) || 4);
  }

  // Must also come before @Get(':slug') for the same reason as by-categories above.
  @Public() @Get('categories')
  categories() { return this.products.listCategories(); }

  @Public() @Get(':slug')
  one(@Param('slug') slug: string) { return this.products.getBySlug(slug); }

  @UseGuards(JwtAuthGuard, RolesGuard) @Roles(UserRole.PRODUCT_VENDOR)
  @ApiBearerAuth() @Get('vendor/mine')
  mine(@CurrentUser() u: JwtPayload) { return this.products.myProducts(u.sub); }

  @UseGuards(JwtAuthGuard, RolesGuard) @Roles(UserRole.PRODUCT_VENDOR)
  @ApiBearerAuth() @Post()
  create(@CurrentUser() u: JwtPayload, @Body() body: any) { return this.products.create(u.sub, body); }

  @UseGuards(JwtAuthGuard, RolesGuard) @Roles(UserRole.PRODUCT_VENDOR)
  @ApiBearerAuth() @Patch(':id')
  update(@CurrentUser() u: JwtPayload, @Param('id') id: string, @Body() body: any) {
    return this.products.update(u.sub, id, body);
  }
}

@Module({
  imports: [MediaModule],
  controllers: [ProductsController],
  providers: [ProductsService],
  exports: [ProductsService],
})
export class ProductsModule {}
