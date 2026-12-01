import {
  Optional,
  Module, Injectable, Controller, Get, Post, Body, Param, Query, UseGuards, Logger,
  NotFoundException, ForbiddenException, BadRequestException, UnauthorizedException, ConflictException,
} from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import {
  IsArray, IsIn, IsOptional, IsString, IsNumber, IsEmail, IsEnum, IsDateString, Matches, Min, ValidateNested, IsBoolean, IsPositive,
} from 'class-validator';
import { Type } from 'class-transformer';
import * as crypto from 'crypto';
import { BookingChannel, MasterOrderStatus, OrderStatus, OrderType, PaymentStatus, UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.module';
import { JwtAuthGuard, OptionalJwtAuthGuard, Public, CurrentUser, JwtPayload, addressSnapshotFields, writeOtpLog, writeOrderTimeline, resolveCommission, resolveProductFee, resolveProductGstLine, buildTaxRateResolver, PLATFORM_FEE_DEFAULT_RATE, isValidIndiaCoords, applySellerFundedDiscountToProductGst, buildDiscountAllocationData, reserveProductStock, getBundleDiscountPercent, buildServiceTaxResolver, SERVICE_GST_FALLBACK_RATE, resolveBookingMinimumCharge, applyBookingMinimum, resolveCityIdForRules, orderServiceModelFor, priceServiceBookingSnapshot, orderFieldsFromSnapshot, pricingEngineEnabled, type OrderServiceModel } from '../../common';
import { CouponsService, CouponsModule } from '../coupons/coupons.module';
import { MembershipsService, MembershipsModule } from '../memberships/memberships.module';
import { CitiesService, CitiesModule } from '../cities/cities.module';
import { PaymentsService, PaymentsModule } from '../payments/payments.module';
import { DispatchService, RoutingService, OrdersModule } from '../orders/orders.module';
import { PaymentNotificationsService, PaymentNotificationsModule } from '../payment-notifications/payment-notifications.module';
import { ShipmentService, LogisticsService, LogisticsModule } from '../logistics/logistics.module';
import { CrmOrderSyncService, CrmSyncModule } from '../crm-sync/crm-sync.module';
import { AuthorizedPersonModule, AuthorizedPersonService, AuthorizedPersonDto } from '../authorized-person/authorized-person.module';
import { StockHoldExpiryService } from './stock-hold-expiry.service';
import { orderLineSnapshot } from '../catalog-variants/variant-rules';
import { bundleRelatedServiceIds, SERVICE_TO_PRODUCT_CATEGORIES } from '../catalog-relations/order-suggestions';
import { CUSTOMER_PARTNER_SELECT } from '../../common/order-view';
import { QUANTITY_FIELDS, resolveQuantityConfig, validateServiceQuantity, validateProductQuantity, lineAmount } from '../../common/quantity';

// ─── Pure functions (no DB) — unit-tested directly, see master-orders.split.spec.ts ───

export type SplitCartItem =
  | { type: 'SERVICE'; serviceId: string; categoryId: string; quantity: number }
  | { type: 'PRODUCT'; productId: string; vendorId: string | null; quantity: number };

export type SplitGroup =
  | { type: 'SERVICE'; categoryId: string; services: { serviceId: string; quantity: number }[] }
  | { type: 'PRODUCT'; vendorId: string | null; items: { productId: string; quantity: number }[] };

// Smart Order Grouping: Same Customer + Same Address + Same Service Category + Same
// Checkout = ONE Order. This function only owns the last axis (category/seller grouping);
// "same customer/address/checkout" falls out for free because checkout() below runs once
// per HTTP request against one resolved address for the whole cart — a second checkout
// (even seconds later, even the identical cart) always produces a new MasterOrder and thus
// new, separate child Orders, so nothing here needs to re-check those three.
//
// Services are grouped by distinct Service.categoryId — every service in the same category
// (e.g. Electrical: Fan Installation + Switch Board Installation) collapses into one child
// Order carrying multiple OrderServiceItem rows (see master-orders.module.ts's
// checkout()/schema.prisma's OrderServiceItem), one per distinct category becomes one
// Order. Products are grouped by distinct Product.vendorId — one child order per seller.
export function groupCartForSplit(items: SplitCartItem[]): SplitGroup[] {
  const servicesByCategory = new Map<string, Map<string, number>>();
  const productsByVendor = new Map<string, Map<string, number>>();

  for (const item of items) {
    if (item.type === 'SERVICE') {
      if (!servicesByCategory.has(item.categoryId)) servicesByCategory.set(item.categoryId, new Map());
      const perCategory = servicesByCategory.get(item.categoryId)!;
      perCategory.set(item.serviceId, (perCategory.get(item.serviceId) || 0) + (item.quantity || 1));
    } else {
      const vendorKey = item.vendorId || '__unassigned__';
      if (!productsByVendor.has(vendorKey)) productsByVendor.set(vendorKey, new Map());
      const perVendor = productsByVendor.get(vendorKey)!;
      perVendor.set(item.productId, (perVendor.get(item.productId) || 0) + (item.quantity || 1));
    }
  }

  const groups: SplitGroup[] = [];
  for (const [categoryId, serviceQty] of servicesByCategory) {
    groups.push({
      type: 'SERVICE',
      categoryId,
      services: Array.from(serviceQty, ([serviceId, quantity]) => ({ serviceId, quantity })),
    });
  }
  for (const [vendorKey, productQty] of productsByVendor) {
    groups.push({
      type: 'PRODUCT',
      vendorId: vendorKey === '__unassigned__' ? null : vendorKey,
      items: Array.from(productQty, ([productId, quantity]) => ({ productId, quantity })),
    });
  }
  return groups;
}

// Pro-rata allocation of one master-level amount (discount, GST, wallet) across child
// groups by their share of the combined subtotal — guarantees the allocations sum to
// exactly `total` (the last group absorbs the rounding remainder) so per-child math never
// silently drifts from what the customer was actually charged.
export function allocateAcrossGroups(groupAmounts: number[], subtotal: number, total: number): number[] {
  if (!groupAmounts.length) return [];
  if (subtotal <= 0 || total === 0) return groupAmounts.map(() => 0);
  const allocations = groupAmounts.map((amt) => Math.round((amt / subtotal) * total * 100) / 100);
  const allocatedSum = allocations.reduce((s, a) => s + a, 0);
  const remainder = Math.round((total - allocatedSum) * 100) / 100;
  allocations[allocations.length - 1] = Math.round((allocations[allocations.length - 1] + remainder) * 100) / 100;
  return allocations;
}

/** "<related product> + <service(s)>" for the bundle discount line; products from the same bridged category first. */
export function bundleLabel(services: any[], products: any[], bundleServiceIds: Set<string>): string {
  const svc = services.filter((s) => bundleServiceIds.has(s.id));
  const cats = new Set(svc.flatMap((s) => [s.category?.slug, s.category?.key].flatMap((k) => SERVICE_TO_PRODUCT_CATEGORIES[String(k || '').toLowerCase()] || [])));
  const prod = products.find((p) => cats.has(String(p.category?.key || '').toLowerCase())) || products[0];
  const names = svc.map((s) => s.name).slice(0, 2).join(', ') + (svc.length > 2 ? ' …' : '');
  return [prod?.name, names].filter(Boolean).join(' + ');
}

/** Bundle discount per group (index-aligned with `groups`): only groups with a bundle-eligible amount get a share. */
export function allocateBundleDiscount(groups: { bundleEligibleAmount?: number }[], bundleDiscount: number): number[] {
  const out = groups.map(() => 0);
  const idx = groups.map((_, i) => i).filter((i) => (groups[i].bundleEligibleAmount || 0) > 0);
  if (!idx.length || bundleDiscount <= 0) return out;
  const weights = idx.map((i) => groups[i].bundleEligibleAmount!);
  allocateAcrossGroups(weights, weights.reduce((s, w) => s + w, 0), bundleDiscount).forEach((a, k) => { out[idx[k]] = a; });
  return out;
}

// Payment Mode business rules — Service.paymentMode is ANY (Online + COD), ONLINE_ONLY, or
// COD_ONLY. A checkout can mix services from several categories (Smart Order Grouping still
// splits them into separate child Orders), but the customer picks ONE payment method for the
// whole cart/checkout — so the cart-wide answer is the intersection of what every individual
// service allows: Online is blocked if ANY item is COD_ONLY; COD is blocked if ANY item is
// ONLINE_ONLY. Pure function — no DB — so both directions are trivially unit-testable.
export function resolveCheckoutPaymentOptions(
  services: { name: string; paymentMode: string }[],
): { online: boolean; cod: boolean; onlineBlockedBy: string | null; codBlockedBy: string | null } {
  const codOnly = services.find((s) => s.paymentMode === 'COD_ONLY') || null;
  const onlineOnly = services.find((s) => s.paymentMode === 'ONLINE_ONLY') || null;
  return {
    online: !codOnly,
    cod: !onlineOnly,
    onlineBlockedBy: codOnly?.name ?? null,
    codBlockedBy: onlineOnly?.name ?? null,
  };
}

const TERMINAL_STATUSES = new Set(['COMPLETED', 'INVOICED', 'CLOSED']);
const CANCELLED_STATUSES = new Set(['CANCELLED', 'REFUNDED']);

// The Master Order's aggregate status, computed live from its children's existing
// OrderStatus values — never persisted as a second source of truth, so it can't drift.
// Per-category workflow *definitions* are out of scope (deferred Fulfillment/Workflow
// Engine); this only answers "what's the overall picture" for tracking/admin views.
export function deriveMasterProgress(childStatuses: string[]): string {
  if (!childStatuses.length) return 'PENDING_PAYMENT';
  if (childStatuses.some((s) => s === 'PENDING_PAYMENT')) return 'PENDING_PAYMENT';
  if (childStatuses.every((s) => CANCELLED_STATUSES.has(s))) return 'CANCELLED';
  const active = childStatuses.filter((s) => !CANCELLED_STATUSES.has(s));
  if (active.length && active.every((s) => TERMINAL_STATUSES.has(s))) return 'COMPLETED';
  if (active.some((s) => TERMINAL_STATUSES.has(s))) return 'PARTIALLY_COMPLETED';
  return 'IN_PROGRESS';
}

// ─── DTOs ───

export class MasterCheckoutItemDto {
  @IsIn(['SERVICE', 'PRODUCT']) type: 'SERVICE' | 'PRODUCT';
  @IsOptional() @IsString() serviceId?: string;
  @IsOptional() @IsString() productId?: string;
  // > 0 here; the real rules (whole numbers vs measurement decimals, min/max, product stock/order
  // limits) are applied per line in priceCart() from the service/product's own settings.
  @IsOptional() @IsNumber() @IsPositive() quantity?: number;
}

class InlineAddressDto {
  @IsOptional() @IsString() label?: string;
  @IsString() fullAddress: string;
  @IsOptional() @IsString() city?: string;
  @IsOptional() @IsString() state?: string;
  @IsOptional() @IsString() pincode?: string;
  @IsOptional() @IsNumber() latitude?: number;
  @IsOptional() @IsNumber() longitude?: number;
}

export class CreateMasterOrderDto {
  @IsArray() @ValidateNested({ each: true }) @Type(() => MasterCheckoutItemDto) items: MasterCheckoutItemDto[];
  @IsOptional() @IsEnum(BookingChannel) channel?: BookingChannel;
  @IsOptional() @IsString() addressId?: string;
  @IsOptional() @ValidateNested() @Type(() => InlineAddressDto) inlineAddress?: InlineAddressDto;
  @IsOptional() @IsDateString() slotStart?: string;
  @IsOptional() @IsDateString() slotEnd?: string;
  @IsOptional() @IsString() couponCode?: string;
  @IsOptional() @IsNumber() @Min(0) walletAmount?: number;
  @IsOptional() @IsString() city?: string;
  @IsOptional() @IsString() gstin?: string;
  @IsOptional() @IsString() gstBusinessName?: string;
  // Emergency visit requested (only an EMERGENCY fee rule reads it; no rule = no fee).
  @IsOptional() @IsBoolean() emergency?: boolean;
  // Phase 1 hardening (M-06) — optional client-supplied dedupe token (e.g. a UUID generated
  // once per "Place Order" press, resent unchanged on any automatic retry). Omit entirely for
  // byte-for-byte today's behaviour; see MasterOrder.idempotencyKey's schema comment.
  @IsOptional() @IsString() idempotencyKey?: string;
  // Set when the cart came from a Remont One CRM WhatsApp cart link (ai-catalog
  // cart-link): lets CrmOrderSyncService report this real order back to the CRM.
  @IsOptional() @Matches(/^[a-f0-9]{32}$/) crmRef?: string;
  // Optional order-scoped Authorized Person for the service orders of this checkout.
  @IsOptional() @ValidateNested() @Type(() => AuthorizedPersonDto) authorizedPerson?: AuthorizedPersonDto;
}

export class PublicMasterCheckoutDto {
  @IsString() name: string;
  @IsString() phone: string;
  @IsOptional() @IsEmail() email?: string;
  @IsArray() @ValidateNested({ each: true }) @Type(() => MasterCheckoutItemDto) items: MasterCheckoutItemDto[];
  @IsOptional() @IsEnum(BookingChannel) channel?: BookingChannel;
  @IsString() fullAddress: string;
  @IsOptional() @IsString() area?: string;
  @IsOptional() @IsString() landmark?: string;
  @IsOptional() @IsString() city?: string;
  @IsOptional() @IsString() state?: string;
  @IsOptional() @IsString() pincode?: string;
  @IsOptional() @IsNumber() latitude?: number;
  @IsOptional() @IsNumber() longitude?: number;
  @IsOptional() @IsDateString() slotStart?: string;
  @IsOptional() @IsDateString() slotEnd?: string;
  @IsOptional() @IsString() couponCode?: string;
  @IsOptional() @IsNumber() @Min(0) walletAmount?: number;
  @IsOptional() @IsString() gstin?: string;
  @IsOptional() @IsString() gstBusinessName?: string;
  @IsOptional() @IsString() idempotencyKey?: string;
  @IsOptional() @Matches(/^[a-f0-9]{32}$/) crmRef?: string;
  @IsOptional() @IsBoolean() emergency?: boolean;
  @IsIn(['ONLINE', 'COD']) paymentMethod: 'ONLINE' | 'COD';
  // Optional order-scoped Authorized Person for the service orders of this checkout.
  @IsOptional() @ValidateNested() @Type(() => AuthorizedPersonDto) authorizedPerson?: AuthorizedPersonDto;
}

/** Public quote — the public checkout's pricing inputs, nothing required beyond the cart. */
/** Signed-in checkout (POST /master-orders): the customer must choose how to pay — never a default. */
export class AuthMasterCheckoutDto extends CreateMasterOrderDto {
  @IsIn(['ONLINE', 'COD'], { message: 'Please choose a payment method: Pay Online or Cash on Service.' }) paymentMethod: 'ONLINE' | 'COD';
}

export class PublicMasterQuoteDto {
  @IsArray() @ValidateNested({ each: true }) @Type(() => MasterCheckoutItemDto) items: MasterCheckoutItemDto[];
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() fullAddress?: string;
  @IsOptional() @IsString() city?: string;
  @IsOptional() @IsString() state?: string;
  @IsOptional() @IsString() pincode?: string;
  @IsOptional() @IsNumber() latitude?: number;
  @IsOptional() @IsNumber() longitude?: number;
  @IsOptional() @IsString() couponCode?: string;
  @IsOptional() @IsDateString() slotStart?: string;
  @IsOptional() @IsBoolean() emergency?: boolean;
}

interface CheckoutOpts {
  customerId?: string;
  guestName?: string;
  guestPhone?: string;
  guestEmail?: string;
  paymentMethod?: 'ONLINE' | 'COD';
}

interface PricedGroup {
  type: 'SERVICE' | 'PRODUCT';
  amount: number;
  categoryId?: string; // SERVICE groups
  vendorId?: string | null; // PRODUCT groups
  items: {
    serviceId?: string; productId?: string; quantity: number; unitPrice: number; totalPrice: number;
    // MEASUREMENT service lines: the entered amount (= quantity) and its unit, stored on
    // OrderServiceItem.measuredQuantity/unitType while its integer `quantity` column stays 1.
    measuredQuantity?: number; unitType?: string | null;
    // Phase 8 — per-item GST snapshot for PRODUCT items, resolved via resolveProductGstLine().
    gstInclusive?: boolean; gstRatePercent?: number; taxableValue?: number; gstAmount?: number;
    // What the customer picked (name + variant options), frozen onto the order line.
    snapshot?: ReturnType<typeof orderLineSnapshot>;
  }[];
  // Phase 7 — resolved+summed marketplace fees for a PRODUCT group, snapshotted onto the
  // child Order's productFeeBreakdown/remontCommission at creation (see checkout() below).
  // The `delivery` component is added later, at settlement (ProductLedgerService).
  productFees?: {
    commission: { amount: number; ruleId: string | null; ruleLabel: string };
    marketing: { amount: number; ruleId: string | null; ruleLabel: string };
    gateway: { amount: number; ruleId: string | null; ruleLabel: string };
    gstOnFees: { amount: number; ratePercent: number };
  };
  // Phase 8 — PRODUCT group GST rollups. productGstOnTop is added to reach the customer's
  // charged total (only EXCLUSIVE lines contribute — an INCLUSIVE line's tax is already
  // embedded in its own price, never added again). productsTaxableAmount is the ex-GST
  // base across every line regardless of treatment — this is what settlement's GROSS_SALE
  // and reporting/breakdown use, per the resolved "seller doesn't earn commission on GST"
  // decision.
  productsTaxableAmount?: number;
  productGstOnTop?: number;
  // SERVICE groups — the booking's effective service GST rate (shared resolver, fallback 18%)
  // and the minimum-charge top-up (pre-GST) already included in `amount`.
  serviceGstRatePercent?: number;
  minimumChargeAdjustment?: number;
  minimumChargeRuleId?: string | null;
  // SERVICE groups — pricing model from the category (null = legacy), the summed commission, and
  // (once discounts are allocated) this booking's own GST split.
  serviceModel?: OrderServiceModel | null;
  section95Status?: string | null;
  commission?: number;
  serviceGst?: number;
  feesTotal?: number;
  lineAmounts?: number[];
  // the pricing engine's confirmed calculation for this booking (stored on the child order)
  snapshot?: any;
  // SERVICE groups — the part of `amount` whose services have a related product in this same
  // cart (bundleRelatedServiceIds); only this part gets the bundle offer.
  bundleEligibleAmount?: number;
}

// ─── Service ───
@Injectable()
export class MasterOrdersService {
  private readonly logger = new Logger(MasterOrdersService.name);
  constructor(
    private prisma: PrismaService,
    private coupons: CouponsService,
    private memberships: MembershipsService,
    private cities: CitiesService,
    private payments: PaymentsService,
    private dispatch: DispatchService,
    private routing: RoutingService,
    private paymentNotify: PaymentNotificationsService,
    private shipments: ShipmentService,
    private logistics: LogisticsService,
    @Optional() private crmSync?: CrmOrderSyncService,
  ) {}

  // Phase 5 — opens the seller-processing window right after payment confirms, instead of
  // creating a Shipment immediately (that now only happens once the seller marks the order
  // ready-for-pickup — see ProductVendorsService.markReadyForPickup(), vendors.module.ts).
  // Best-effort, called from a .catch()-guarded call site — never allowed to fail checkout.
  private async openSellerFulfillmentWindow(orderId: string): Promise<void> {
    await this.prisma.order.update({
      where: { id: orderId },
      data: { productFulfillmentStage: 'AWAITING_SELLER', productFulfillmentAt: new Date() },
    });
    await writeOrderTimeline(this.prisma, { orderId, status: 'AWAITING_SELLER' });
  }

  /**
   * Debits the wallet of the order's OWN customer, inside the caller's transaction (so the debit
   * commits or rolls back with the order state it pays for). A single conditional decrement — the
   * balance check and the decrement are one statement, so two concurrent debits can never take the
   * wallet below zero.
   */
  private async debitWalletForOrder(tx: any, customerId: string, amount: number, masterOrderId: string, masterOrderNumber: string) {
    const debited = await tx.user.updateMany({
      where: { id: customerId, walletBalance: { gte: amount } },
      data: { walletBalance: { decrement: amount } },
    });
    if (debited.count !== 1) throw new BadRequestException('Insufficient wallet balance');
    const after = await tx.user.findUnique({ where: { id: customerId }, select: { walletBalance: true } });
    await tx.walletTransaction.create({
      data: {
        userId: customerId, type: 'DEBIT', reason: 'ORDER_PAYMENT', amount, balanceAfter: after.walletBalance,
        orderId: masterOrderId, notes: `Payment for order ${masterOrderNumber}`,
      },
    });
  }

  /**
   * Customer-facing cart number, e.g. RM251015-7K3QZP. Previously "count of today's carts + 1",
   * which two concurrent checkouts computed identically (unique-constraint crash). Now a random
   * suffix (32^6 ≈ 1.07 billion per day) checked against existing numbers; the @unique column
   * remains the final guard.
   */
  async generateMasterOrderNumber(): Promise<string> {
    const ymd = new Date().toISOString().slice(2, 10).replace(/-/g, '');
    const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
    for (let attempt = 0; attempt < 5; attempt++) {
      const bytes = crypto.randomBytes(6);
      const suffix = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
      const candidate = `RM${ymd}-${suffix}`;
      if (!(await this.prisma.masterOrder.findUnique({ where: { masterOrderNumber: candidate }, select: { id: true } }))) return candidate;
    }
    throw new ConflictException('Could not allocate an order number — please retry');
  }

  /** Services in this cart that have a related product in it (see bundleRelatedServiceIds). */
  private async bundleRelatedServices(services: any[], products: any[]): Promise<Set<string>> {
    const sIds = services.map((s) => s.id), pIds = products.map((p) => p.id);
    const edges = await this.prisma.catalogRelation.findMany({
      where: {
        isActive: true,
        OR: [
          { fromType: 'SERVICE', fromId: { in: sIds }, toType: 'PRODUCT', toId: { in: pIds } },
          { fromType: 'PRODUCT', fromId: { in: pIds }, toType: 'SERVICE', toId: { in: sIds } },
        ],
      },
      select: { fromType: true, fromId: true, toId: true },
    });
    return bundleRelatedServiceIds(
      services.map((s) => ({ id: s.id, categoryKeys: [s.category?.slug, s.category?.key] })),
      products.map((p) => ({ id: p.id, categoryKey: p.category?.key })),
      edges.map((e) => (e.fromType === 'SERVICE' ? { serviceId: e.fromId, productId: e.toId } : { serviceId: e.toId, productId: e.fromId })),
    );
  }

  private async priceCart(dto: CreateMasterOrderDto, customerId: string | undefined, persist: { persistInlineAddress: boolean; verifiedCustomer?: boolean }) {
    let orderCityId: string | null = null;
    if (dto.city) {
      const cityRow = await this.cities.getByName(dto.city);
      if (cityRow && !cityRow.isActive) throw new BadRequestException(`${cityRow.name} is not currently accepting orders`);
      orderCityId = cityRow?.id || null;
    }
    // Service rules need the booking's city even without a recognised city name: the customer's
    // own saved address, else the inline address. Unrecognised → all-city rules only.
    if (!orderCityId) {
      orderCityId = await resolveCityIdForRules(this.prisma, { addressId: dto.addressId, customerId, inlineCity: dto.inlineAddress?.city });
    }

    // Fetch + validate every referenced service/product once
    const serviceIds = Array.from(new Set(dto.items.filter((i) => i.type === 'SERVICE').map((i) => i.serviceId).filter(Boolean))) as string[];
    const productIds = Array.from(new Set(dto.items.filter((i) => i.type === 'PRODUCT').map((i) => i.productId).filter(Boolean))) as string[];
    const [services, products] = await Promise.all([
      this.prisma.service.findMany({ where: { id: { in: serviceIds } }, include: { category: { select: { serviceModel: true, gstSection95Status: true, partnerGstProfile: true, slug: true, key: true, ...QUANTITY_FIELDS } }, variantGroup: { select: { optionNames: true } } } }),
      this.prisma.product.findMany({ where: { id: { in: productIds } }, include: { category: { select: { key: true } }, variantGroup: { select: { optionNames: true } } } }),
    ]);
    const serviceMap = new Map(services.map((s) => [s.id, s]));
    const productMap = new Map(products.map((p) => [p.id, p]));

    const splitItems: SplitCartItem[] = [];
    for (const item of dto.items) {
      if (item.type === 'SERVICE') {
        const svc = item.serviceId ? serviceMap.get(item.serviceId) : undefined;
        if (!svc || !svc.isActive) throw new NotFoundException(`Service not found or inactive: ${item.serviceId}`);
        splitItems.push({ type: 'SERVICE', serviceId: svc.id, categoryId: svc.categoryId, quantity: item.quantity || 1 });
      } else {
        const p = item.productId ? productMap.get(item.productId) : undefined;
        if (!p || !p.isActive) throw new NotFoundException(`Product not found or inactive: ${item.productId}`);
        splitItems.push({ type: 'PRODUCT', productId: p.id, vendorId: p.vendorId, quantity: item.quantity || 1 });
      }
    }

    const groups = groupCartForSplit(splitItems);
    if (!groups.length) throw new BadRequestException('No valid items to order');

    // Quantity rules, on the merged per-service / per-product totals (the same id twice in a cart
    // is one line): measurement services take decimals within their min/max, everything else is a
    // whole number; products also stay within their order limit (stock is reserved at checkout).
    const qtyConfig = new Map(services.map((s) => [s.id, resolveQuantityConfig(s as any, (s as any).category)]));
    for (const g of groups) {
      if (g.type === 'SERVICE') {
        for (const line of g.services) line.quantity = validateServiceQuantity(qtyConfig.get(line.serviceId)!, line.quantity, serviceMap.get(line.serviceId)!.name);
      } else {
        for (const it of g.items) it.quantity = validateProductQuantity(productMap.get(it.productId)! as any, it.quantity);
      }
    }

    // Price each group — mirrors OrdersService.create()'s per-item pricing exactly
    // (city price override for services, Product.price * qty for products), applied once
    // per group instead of once for the whole cart.
    const cityPriceCache = new Map<string, number | null>();
    const commissionByService = new Map<string, { commissionAmount: number; ruleId: string | null; ruleLabel: string }>();
    // Phase 8 — lazily resolved at most once per checkout() call (only if the cart actually
    // has a PRODUCT group), reused for every PRODUCT item below — exactly the same resolver
    // invoices.module.ts's Type 3 branch already uses. Lazy so a pure-SERVICE cart never
    // issues this query at all.
    let prodTax: Awaited<ReturnType<typeof buildTaxRateResolver>> | null = null;
    const getProdTax = async () => (prodTax ??= await buildTaxRateResolver(this.prisma, 'PRODUCT'));
    let svcTaxResolver: Awaited<ReturnType<typeof buildServiceTaxResolver>> | null = null;
    const getSvcTax = async () => (svcTaxResolver ??= await buildServiceTaxResolver(this.prisma));
    const pricedGroups: PricedGroup[] = [];
    for (const g of groups) {
      if (g.type === 'SERVICE') {
        let amount = 0;
        const items: PricedGroup['items'] = [];
        for (const line of g.services) {
          const svc = serviceMap.get(line.serviceId)!;
          let unitPrice = Number(svc.basePrice);
          if (dto.city) {
            if (!cityPriceCache.has(line.serviceId)) {
              cityPriceCache.set(line.serviceId, await this.cities.getServicePrice(dto.city, line.serviceId));
            }
            const override = cityPriceCache.get(line.serviceId);
            if (override !== null && override !== undefined) unitPrice = override;
          }
          // Exact to the paisa (5000 sq. ft. × ₹25 = ₹1,25,000.00) — see lineAmount().
          const totalPrice = lineAmount(unitPrice, line.quantity);
          amount = lineAmount(1, amount + totalPrice);
          const cfg = qtyConfig.get(line.serviceId)!;
          const measured = cfg.mode === 'MEASUREMENT';
          items.push({
            serviceId: line.serviceId, quantity: line.quantity, unitPrice, totalPrice, snapshot: orderLineSnapshot(svc),
            ...(measured ? { measuredQuantity: line.quantity, unitType: cfg.unitType } : {}),
          });
        }
        // Service GST rate per line from the ONE shared source (TaxConfig/SAC or the
        // service's own override, else the 18% every checkout path already charged).
        const svcTax = await getSvcTax();
        const lineRates = items.map((it) => {
          const svc = serviceMap.get(it.serviceId!)!;
          return svcTax.rateFor(svc.hsnSac, svc.gstOverridePercent);
        });
        const uniformRate = lineRates.every((r) => r === lineRates[0]);
        const effRate = uniformRate || amount <= 0
          ? (lineRates[0] ?? SERVICE_GST_FALLBACK_RATE)
          : items.reduce((sum, it, i) => sum + it.totalPrice * lineRates[i], 0) / amount;
        // Minimum service charge — per booking, GST-inclusive (MINIMUM_CHARGE rules; none = no-op).
        const minimum = await resolveBookingMinimumCharge(
          this.prisma, items.map((it) => ({ serviceId: it.serviceId!, categoryId: serviceMap.get(it.serviceId!)!.categoryId })), orderCityId,
        );
        const topUp = applyBookingMinimum(items.map((it) => it.totalPrice), effRate, minimum.minimum);
        // Commission — the existing rules, unchanged, on each line's amount as actually charged
        // (its share of any minimum top-up included), resolved once per line as before.
        for (const [i, it] of items.entries()) {
          const svc = serviceMap.get(it.serviceId!)!;
          commissionByService.set(it.serviceId!, await resolveCommission(this.prisma, {
            serviceId: svc.id, categoryId: svc.categoryId, cityId: orderCityId, amount: topUp.lineAmounts[i],
          }));
        }
        pricedGroups.push({
          type: 'SERVICE', amount: topUp.adjustment > 0 ? Math.round((amount + topUp.adjustment) * 100) / 100 : amount,
          categoryId: g.categoryId, items,
          serviceGstRatePercent: effRate,
          serviceModel: orderServiceModelFor((serviceMap.get(items[0].serviceId!) as any)?.category?.serviceModel),
          section95Status: (serviceMap.get(items[0].serviceId!) as any)?.category?.gstSection95Status ?? null,
          commission: Math.round(items.reduce((sum, it) => sum + (commissionByService.get(it.serviceId!)?.commissionAmount || 0), 0) * 100) / 100,
          lineAmounts: items.map((_, k) => (topUp.adjustment > 0 ? topUp.lineAmounts[k] : items[k].totalPrice)),
          minimumChargeAdjustment: topUp.adjustment,
          minimumChargeRuleId: topUp.adjustment > 0 ? minimum.ruleId : null,
        });
      } else {
        let amount = 0;
        let productsTaxableAmount = 0, productGstOnTop = 0;
        const items: PricedGroup['items'] = [];
        for (const it of g.items) {
          const p = productMap.get(it.productId)!;
          const totalPrice = lineAmount(Number(p.price), it.quantity);
          amount = lineAmount(1, amount + totalPrice);
          // Phase 8 — resolve this line's real GST treatment instead of the old flat-18%-
          // on-the-whole-cart approach. An INCLUSIVE line's tax is only ever a split of the
          // price shown (never added again below); an EXCLUSIVE line's tax genuinely adds
          // to what the customer is charged.
          const gstLine = await resolveProductGstLine(await getProdTax(), p, totalPrice);
          productsTaxableAmount += gstLine.taxableValue;
          if (!gstLine.inclusive) productGstOnTop += gstLine.gstAmount;
          items.push({
            productId: it.productId, quantity: it.quantity, unitPrice: Number(p.price), totalPrice,
            gstInclusive: gstLine.inclusive, gstRatePercent: gstLine.ratePercent,
            taxableValue: gstLine.taxableValue, gstAmount: gstLine.gstAmount,
            snapshot: orderLineSnapshot(p),
          });
        }

        // Phase 7 — resolve commission/marketing/gateway per line, summed across the group
        // (one child Order per vendor, so this is the order-level total), same await-in-loop
        // spirit as the SERVICE branch's commissionByService above. Falls back to 0 whenever
        // no ProductFeeRule is configured — never a hardcoded percentage.
        let commissionTotal = 0, marketingTotal = 0, gatewayTotal = 0;
        let commissionRuleId: string | null = null, commissionRuleLabel = 'No rule — ₹0';
        let marketingRuleId: string | null = null, marketingRuleLabel = 'No rule — ₹0';
        let gatewayRuleId: string | null = null, gatewayRuleLabel = 'No rule — ₹0';
        for (const it of items) {
          const p = productMap.get(it.productId!)!;
          // C-01 fix — fee base must be the resolved ex-GST taxable value (it.taxableValue,
          // from resolveProductGstLine() above), not the gross line total. For a GST-Exclusive
          // (or 0%/exempt) line these are numerically identical, so this is a no-op there; it
          // only changes anything for a GST-Inclusive line, where totalPrice includes tax that
          // was never the seller's revenue to pay commission against.
          const [commission, marketing, gateway] = await Promise.all([
            resolveProductFee(this.prisma, { feeType: 'COMMISSION', productId: p.id, productCategoryId: p.categoryId, amount: it.taxableValue! }),
            resolveProductFee(this.prisma, { feeType: 'MARKETING', productId: p.id, productCategoryId: p.categoryId, amount: it.taxableValue! }),
            resolveProductFee(this.prisma, { feeType: 'GATEWAY', productId: p.id, productCategoryId: p.categoryId, amount: it.taxableValue! }),
          ]);
          commissionTotal += commission.feeAmount; commissionRuleId = commission.ruleId; commissionRuleLabel = commission.ruleLabel;
          marketingTotal += marketing.feeAmount; marketingRuleId = marketing.ruleId; marketingRuleLabel = marketing.ruleLabel;
          gatewayTotal += gateway.feeAmount; gatewayRuleId = gateway.ruleId; gatewayRuleLabel = gateway.ruleLabel;
        }
        // GST on Remont's own fees (commission + marketing + gateway) — reuses the exact
        // same PLATFORM_FEE tax scope invoices.module.ts already uses for "Marketplace
        // Commission" GST, so the two never disagree.
        const feeTax = await buildTaxRateResolver(this.prisma, 'PLATFORM_FEE', PLATFORM_FEE_DEFAULT_RATE);
        const gstRate = feeTax.rateFor(null, null);
        const totalFees = commissionTotal + marketingTotal + gatewayTotal;
        const gstOnFeesAmount = Math.round(((totalFees * gstRate) / 100) * 100) / 100;

        pricedGroups.push({
          type: 'PRODUCT', amount, vendorId: g.vendorId, items,
          productsTaxableAmount, productGstOnTop,
          productFees: {
            commission: { amount: commissionTotal, ruleId: commissionRuleId, ruleLabel: commissionRuleLabel },
            marketing: { amount: marketingTotal, ruleId: marketingRuleId, ruleLabel: marketingRuleLabel },
            gateway: { amount: gatewayTotal, ruleId: gatewayRuleId, ruleLabel: gatewayRuleLabel },
            gstOnFees: { amount: gstOnFeesAmount, ratePercent: gstRate },
          },
        });
      }
    }

    // Resolve address — same addressId / inline-address pattern as CreateOrderDto
    let resolvedAddressId = dto.addressId;
    let resolvedAddress: Awaited<ReturnType<typeof this.prisma.address.findUnique>> = null;
    // Where delivery is priced from. Checkout uses the (created or saved) address row; a quote
    // never creates rows, so it passes the same coordinates/city the row would have held.
    let deliveryLocation: { addressId?: string; lat?: number; lng?: number; city?: string } = {};
    if (!persist.persistInlineAddress && !resolvedAddressId && dto.inlineAddress) {
      const quoteCoordsValid = isValidIndiaCoords(dto.inlineAddress.latitude, dto.inlineAddress.longitude);
      deliveryLocation = {
        lat: quoteCoordsValid ? dto.inlineAddress.latitude! : 0,
        lng: quoteCoordsValid ? dto.inlineAddress.longitude! : 0,
        city: dto.inlineAddress.city || '',
      };
    } else if (!resolvedAddressId && dto.inlineAddress) {
      // Bounds-check client-supplied coords before trusting them for dispatch distance math
      // — same guard publicProductCheckout() already applies; a garbage/out-of-range value
      // (or one of Null Island's (0,0)) is stored as "no coords" rather than corrupting
      // nearest-vendor matching for this order.
      const hasValidCoords = isValidIndiaCoords(dto.inlineAddress.latitude, dto.inlineAddress.longitude);
      resolvedAddress = await this.prisma.address.create({
        data: {
          userId: customerId!,
          label: dto.inlineAddress.label || 'Delivery Address',
          fullAddress: dto.inlineAddress.fullAddress,
          city: dto.inlineAddress.city || '',
          state: dto.inlineAddress.state || '',
          pincode: dto.inlineAddress.pincode || '',
          latitude: hasValidCoords ? dto.inlineAddress.latitude! : 0,
          longitude: hasValidCoords ? dto.inlineAddress.longitude! : 0,
        },
      });
      resolvedAddressId = resolvedAddress.id;
      deliveryLocation = { addressId: resolvedAddressId };
    } else if (resolvedAddressId) {
      // An existing saved address was selected — snapshot it as it is *right now*.
      // Later edits to this Address row must not retroactively change this order.
      resolvedAddress = await this.prisma.address.findUnique({ where: { id: resolvedAddressId } });
      // A quote only prices from an address the caller owns (checkout keeps its existing behaviour).
      if (!persist.persistInlineAddress && resolvedAddress && resolvedAddress.userId !== customerId) {
        resolvedAddress = null;
        resolvedAddressId = undefined;
      } else {
        deliveryLocation = { addressId: resolvedAddressId };
      }
    }

    // Phase 4 — delivery charge per PRODUCT group (backend/src/modules/logistics). Unlike
    // GST/discount/wallet below, this is naturally a per-group number already (each PRODUCT
    // group already has its own vendor/product) — never pooled-then-split via
    // allocateAcrossGroups(), each child Order just gets its own group's own charge directly.
    // Needs resolvedAddressId, so this must run after address resolution above. A flat line
    // item, deliberately not itself subject to the GST computed below (a stated
    // simplification, not a tax-correctness claim).
    const groupDelivery = await Promise.all(pricedGroups.map(async (g) => {
      if (g.type !== 'PRODUCT' || !g.items.length) return { tier: null as any, charge: 0 };
      const eligibility = await this.logistics.checkEligibility({ productId: g.items[0].productId!, ...deliveryLocation });
      return { tier: eligibility.tier, charge: eligibility.charge };
    }));
    const deliveryCharge = groupDelivery.reduce((s, d) => s + d.charge, 0);

    // Master-level totals — computed once against the combined subtotal, exactly like
    // OrdersService.create() does for a single order. No promotion-eligibility logic
    // beyond what CouponsService.validate() already does (unchanged, out of scope here).
    const grossServiceAmount = pricedGroups.filter((g) => g.type === 'SERVICE').reduce((s, g) => s + g.amount, 0);
    const grossProductAmount = pricedGroups.filter((g) => g.type === 'PRODUCT').reduce((s, g) => s + g.amount, 0);
    const subtotal = grossServiceAmount + grossProductAmount;
    if (subtotal <= 0) throw new BadRequestException('Order total must be greater than zero');

    // Bundle offer — applies only to a service bought together with a RELATED product in this
    // same checkout (admin CatalogRelation, or the service↔product category bridge — see
    // bundleRelatedServiceIds()); an unrelated mix (pest control + plywood) gets nothing. Reduces
    // only those services, never products. Percent is admin-configurable (SiteSetting
    // 'bundle_discount_percent', see getBundleDiscountPercent()) and gets frozen onto each
    // affected child Order below, so a later admin change never retroactively alters an
    // already-placed order's total.
    const bundleServiceIds = grossServiceAmount > 0 && grossProductAmount > 0
      ? await this.bundleRelatedServices(services, products)
      : new Set<string>();
    for (const g of pricedGroups) {
      if (g.type !== 'SERVICE') continue;
      g.bundleEligibleAmount = Math.round(g.items.reduce((s, it, k) => s + (bundleServiceIds.has(it.serviceId!) ? (g.lineAmounts?.[k] ?? it.totalPrice) : 0), 0) * 100) / 100;
    }
    const bundleEligibleServiceAmount = pricedGroups.reduce((s, g) => s + (g.bundleEligibleAmount || 0), 0);
    const isBundleOrder = bundleEligibleServiceAmount > 0;
    const bundleDiscountPercent = isBundleOrder ? await getBundleDiscountPercent(this.prisma) : 0;
    const bundleDiscount = isBundleOrder ? Math.round(((bundleEligibleServiceAmount * bundleDiscountPercent) / 100) * 100) / 100 : 0;

    // A membership belongs to a verified account: a guest checkout (customer matched only by a
    // typed phone number) never gets another account's membership discount.
    const membershipPct = customerId && persist.verifiedCustomer !== false ? await this.memberships.getActiveDiscount(customerId) : 0;
    const membershipDiscount = Math.round(((subtotal * membershipPct) / 100) * 100) / 100;

    let couponDiscount = 0;
    let couponId: string | undefined;
    // Phase 3 (C-02/C-03) — who bears this coupon's discount; read from Coupon.fundedBy,
    // defaulting to PLATFORM (today's unchanged behaviour) whenever there's no coupon at
    // all (a membership-only discount is always platform-funded — it isn't tied to any
    // one seller). See applySellerFundedDiscountToProductGst() below for what SELLER does.
    let couponFundedBy: 'PLATFORM' | 'SELLER' = 'PLATFORM';
    if (dto.couponCode) {
      const v = await this.coupons.validate(dto.couponCode, customerId, subtotal - membershipDiscount - bundleDiscount);
      if (!v.valid) throw new BadRequestException(v.reason);
      couponDiscount = v.discountAmount || 0;
      couponId = v.coupon?.id;
      couponFundedBy = (v.coupon as any)?.fundedBy === 'SELLER' ? 'SELLER' : 'PLATFORM';
    }

    const discountedSubtotal = subtotal - membershipDiscount - couponDiscount - bundleDiscount;
    // Phase 8 — SERVICE-side GST stays flat 18%, applied to the service's own discounted
    // share (unchanged methodology, just no longer blended with products). PRODUCT-side
    // GST is the sum of each group's already-resolved real per-item GST (§ pricing loop
    // above) — an INCLUSIVE line's tax is embedded in its price and never added here; only
    // EXCLUSIVE lines contribute to productGstOnTop.
    const serviceDiscountShare = grossServiceAmount > 0
      ? allocateAcrossGroups([grossServiceAmount], subtotal, membershipDiscount + couponDiscount)[0]
      : 0;
    const discountedServiceAmount = Math.max(0, grossServiceAmount - serviceDiscountShare - bundleDiscount);
    // Shared service GST source: each booking's resolved rate (identical to the old flat 18%
    // whenever every service resolves to the same rate — the case until a CA-approved TaxConfig
    // is set). Mixed rates use the amount-weighted effective rate.
    const svcGroupsForRate = pricedGroups.filter((g) => g.type === 'SERVICE');
    const svcRateList = svcGroupsForRate.map((g) => g.serviceGstRatePercent ?? SERVICE_GST_FALLBACK_RATE);
    const svcRateBase = svcGroupsForRate.reduce((sum, g) => sum + g.amount, 0);
    const effectiveServiceGstRate = !svcRateList.length
      ? SERVICE_GST_FALLBACK_RATE
      : svcRateList.every((r) => r === svcRateList[0]) || svcRateBase <= 0
        ? svcRateList[0]
        : svcGroupsForRate.reduce((sum, g, k) => sum + g.amount * svcRateList[k], 0) / svcRateBase;
    let serviceGstAmount = Math.round(discountedServiceAmount * (effectiveServiceGstRate / 100) * 100) / 100;
    // Service models (ServiceCategory.serviceModel): each booking is priced by the pricing engine —
    // the same rules, frozen into the snapshot stored on the child order — with that booking's share
    // of the discounts (the same allocation checkout() uses). Missing, unapproved or conflicting
    // configuration blocks the checkout instead of guessing a rate.
    let serviceFeesTotal = 0;
    if (svcGroupsForRate.some((g) => g.serviceModel) && (await pricingEngineEnabled(this.prisma))) {
      const discounts = allocateAcrossGroups(pricedGroups.map((g) => g.amount), subtotal, membershipDiscount + couponDiscount);
      const svcIdx = pricedGroups.map((_, i) => i).filter((i) => pricedGroups[i].type === 'SERVICE');
      const bundles = allocateBundleDiscount(pricedGroups, bundleDiscount);
      serviceGstAmount = 0;
      for (const i of svcIdx) {
        const g = pricedGroups[i];
        const discount = (discounts[i] || 0) + bundles[i];
        const first = serviceMap.get(g.items[0].serviceId!) as any;
        const snap = await priceServiceBookingSnapshot(this.prisma, {
          lines: g.items.map((it, n) => ({ service: serviceMap.get(it.serviceId!) as any, amount: g.lineAmounts?.[n] ?? it.totalPrice })),
          category: first?.category, cityId: orderCityId, discount,
          slotStart: (dto as any).slotStart || null, emergency: !!(dto as any).emergency,
        });
        if (snap) {
          g.snapshot = snap;
          g.serviceGst = snap.result.gstAmount;
          g.feesTotal = snap.result.feesTotal;
        } else {
          g.serviceGst = Math.round(Math.max(0, g.amount - discount) * ((g.serviceGstRatePercent ?? SERVICE_GST_FALLBACK_RATE) / 100) * 100) / 100;
        }
        serviceGstAmount = Math.round((serviceGstAmount + g.serviceGst) * 100) / 100;
        serviceFeesTotal = Math.round((serviceFeesTotal + (g.feesTotal || 0)) * 100) / 100;
      }
    }
    const productGstOnTop = pricedGroups.filter((g) => g.type === 'PRODUCT').reduce((s, g) => s + (g.productGstOnTop || 0), 0);
    const gstAmount = Math.round((serviceGstAmount + productGstOnTop) * 100) / 100;
    const walletUsed = Math.min(dto.walletAmount || 0, discountedSubtotal + serviceFeesTotal + gstAmount + deliveryCharge);
    const totalAmount = Math.max(0, discountedSubtotal + serviceFeesTotal + gstAmount + deliveryCharge - walletUsed);


    return {
      orderCityId, services, products, groups, pricedGroups, commissionByService, resolvedAddressId, resolvedAddress,
      groupDelivery, deliveryCharge, grossServiceAmount, grossProductAmount, subtotal, isBundleOrder, bundleDiscountPercent,
      bundleDiscount, membershipDiscount, couponDiscount, couponId, couponFundedBy, discountedSubtotal, serviceGstAmount,
      productGstOnTop, gstAmount, walletUsed, totalAmount, serviceFeesTotal, bundleServiceIds,
    };
  }

  /**
   * The price a customer is shown before paying — produced by the SAME priceCart() checkout()
   * charges with, so quote = checkout total = payment amount. Writes nothing (no guest user,
   * no address row). A guest is matched by phone only to apply their existing membership, the
   * same way checkout() resolves them. Commission and other internal splits are not exposed.
   */
  async quote(dto: CreateMasterOrderDto, opts: { customerId?: string }) {
    if (!dto.items?.length) throw new BadRequestException('Cart is empty');
    // Only an AUTHENTICATED caller's own customer id is ever used. The public quote never looks a
    // customer up from a typed phone number — that would reveal another person's membership /
    // coupon eligibility to anyone. Guests are quoted as anonymous; guest checkout pricing itself
    // is unchanged.
    const customerId = opts.customerId;
    const p = await this.priceCart(dto, customerId, { persistInlineAddress: false });
    const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
    const minimumChargeAdjustment = round2(p.pricedGroups.reduce((sum, g) => sum + (g.minimumChargeAdjustment || 0), 0));
    return {
      currency: 'INR',
      bookings: p.pricedGroups.map((g) => ({
        type: g.type,
        amount: round2(g.amount),
        minimumChargeAdjustment: g.minimumChargeAdjustment || 0,
        // service bookings priced by the pricing engine: every charge the customer pays, with its GST
        ...(g.snapshot ? {
          serviceModel: g.snapshot.params.model,
          charges: g.snapshot.result.components.map((c: any) => ({ label: c.label, code: c.code, amount: c.taxable, gstRatePercent: c.ratePercent, gst: c.gst })),
          total: g.snapshot.result.customerTotal,
        } : {}),
        items: g.items.map((it) => ({
          serviceId: it.serviceId, productId: it.productId, quantity: it.quantity, unitPrice: it.unitPrice, totalPrice: it.totalPrice,
          ...(it.measuredQuantity != null ? { unitType: it.unitType ?? null } : {}),
        })),
      })),
      subtotal: round2(p.subtotal),
      minimumChargeAdjustment,
      bundleDiscount: p.bundleDiscount,
      bundleDiscountPercent: p.bundleDiscountPercent,
      // e.g. "Split AC 1.5 Ton + AC Installation" — what the bundle discount is for (cart line label).
      bundleLabel: p.bundleDiscount > 0 ? bundleLabel(p.services, p.products, p.bundleServiceIds) : null,
      membershipDiscount: p.membershipDiscount,
      couponDiscount: p.couponDiscount,
      serviceGstAmount: p.serviceGstAmount,
      serviceFeesTotal: p.serviceFeesTotal,
      productGstAmount: round2(p.productGstOnTop),
      gstAmount: p.gstAmount,
      deliveryCharge: p.deliveryCharge,
      walletUsed: p.walletUsed,
      totalAmount: round2(p.totalAmount),
    };
  }

  // The Child Order Engine: one cart, one checkout, one payment, one order number for the
  // customer — internally splits into one Order per distinct service and one Order per
  // distinct product seller, all linked under one MasterOrder.
  async checkout(dto: CreateMasterOrderDto, opts: CheckoutOpts) {
    // No default and nothing written first: an order is only ever created for a payment method the customer chose.
    if (opts.paymentMethod !== 'ONLINE' && opts.paymentMethod !== 'COD') {
      throw new BadRequestException('Please choose a payment method: Pay Online or Cash on Service.');
    }
    if (!dto.items?.length) throw new BadRequestException('Cart is empty');

    // Idempotency (M-06) — opt-in: a client that sends idempotencyKey gets double-click/
    // network-retry protection; one that doesn't behaves exactly as before. Checked up front
    // as a fast path; the @unique constraint (caught below, around the actual insert) is what
    // closes the race for two concurrent requests racing on the same key, not this read alone.
    if (dto.idempotencyKey) {
      const existing = await this.prisma.masterOrder.findUnique({ where: { idempotencyKey: dto.idempotencyKey } });
      if (existing) return this.resumeCheckoutResponse(this.assertSameCheckoutOwner(existing, opts));
    }

    // WALLET OWNERSHIP — a wallet may only be spent by its verified owner, i.e. a caller whose
    // customerId came from a verified login (JWT). A guest checkout identifies a customer by a
    // submitted phone number only, which proves nothing, so it can never use a wallet. Checked
    // before any row is created or any balance is read.
    if ((dto.walletAmount || 0) > 0 && !opts.customerId) {
      throw new UnauthorizedException('Please log in to pay with your Remont wallet');
    }

    // Resolve customer — authenticated customerId, or guest find-or-create by phone
    // (same pattern as GuestBookingService.book() in orders.module.ts).
    let customerId = opts.customerId;
    if (!customerId) {
      if (!opts.guestPhone || !opts.guestName) throw new BadRequestException('Name and phone required for guest checkout');
      let user = await this.prisma.user.findUnique({ where: { phone: opts.guestPhone } });
      if (!user) {
        user = await this.prisma.user.create({
          data: { phone: opts.guestPhone, name: opts.guestName, email: opts.guestEmail || undefined, role: UserRole.CUSTOMER, isVerified: false },
        });
      }
      customerId = user.id;
    }

    const {
      services, products, groups, pricedGroups, commissionByService, resolvedAddressId, resolvedAddress,
      groupDelivery, deliveryCharge, grossServiceAmount, grossProductAmount, subtotal, isBundleOrder, bundleDiscountPercent,
      bundleDiscount, membershipDiscount, couponDiscount, couponId, couponFundedBy, serviceGstAmount,
      gstAmount, walletUsed, totalAmount,
    } = await this.priceCart(dto, customerId, { persistInlineAddress: true, verifiedCustomer: !!opts.customerId });

    // Checked up front, before any rows are created — the actual debit happens later
    // (immediately below for COD, or in confirmPayment() for ONLINE) so an abandoned or
    // failed online payment never takes the customer's wallet money for an order that
    // never actually got confirmed.
    if (walletUsed > 0) {
      const walletUser = await this.prisma.user.findUnique({ where: { id: customerId }, select: { walletBalance: true } });
      if (!walletUser || Number(walletUser.walletBalance) < walletUsed) throw new BadRequestException('Insufficient wallet balance');
    }

    // Cash payment is allowed for any mix of products and services — "Cash on Delivery"
    // for product groups, "Cash on Service" for service groups (technician collects after
    // the job, same as COD collects at the door); both just mean "don't charge upfront
    // online," so one flag covers both. A coupon-applied order is forced to ONLINE by the
    // frontend (nothing to enforce server-side beyond what's already validated above).
    const paymentMethod = opts.paymentMethod;
    const confirmUpfront = paymentMethod === 'COD';

    // Service-level payment restriction (admin-configurable, Service.paymentMode) — the
    // whole checkout is one payment for the cart, so every service in it must actually
    // allow the chosen method. Same rule OrdersService.switchToCod()/retryPayment() and
    // GuestBookingService.book() enforce, so a mixed cart can never quietly bypass it via
    // the Master Order path.
    const paymentOptions = resolveCheckoutPaymentOptions(services);
    if (paymentMethod === 'COD' && !paymentOptions.cod) {
      throw new BadRequestException(
        `${paymentOptions.codBlockedBy} requires online payment — Cash on Delivery isn't available for this order.`,
      );
    }
    if (paymentMethod === 'ONLINE' && !paymentOptions.online) {
      throw new BadRequestException(
        `${paymentOptions.onlineBlockedBy} is Cash on Delivery only — online payment isn't available for this order.`,
      );
    }

    // Allocate master-level discount/GST/wallet back down to each child group,
    // proportionally, exact-sum-preserving — so every child Order's own pricing fields
    // (read directly by the existing complete()/invoice-generation code) stay consistent.
    const groupAmounts = pricedGroups.map((g) => g.amount);
    const groupDiscounts = allocateAcrossGroups(groupAmounts, subtotal, membershipDiscount + couponDiscount);

    // Phase 3 (C-02/C-03) — a SELLER-funded coupon actually reduces the affected PRODUCT
    // group's own taxable value/GST by its discount share (see
    // applySellerFundedDiscountToProductGst() in common/index.ts for why this is exact,
    // not an approximation). Mutating pricedGroups here — before groupGst/the order-create
    // loop below read productGstOnTop/productsTaxableAmount/items — means every downstream
    // consumer (child Order's own GST snapshot, and ProductLedgerService.settleProductOrder()
    // reading order.productsTaxableAmount later) picks up the reduced figure for free, with
    // no separate change needed there. PLATFORM-funded (the default) is a no-op: every
    // PRODUCT group's taxable value/GST stays exactly as resolved pre-discount, unchanged.
    const groupTaxableAdjustment = pricedGroups.map(() => 0);
    if (couponFundedBy === 'SELLER') {
      pricedGroups.forEach((g, i) => {
        if (g.type !== 'PRODUCT') return;
        const before = g.productsTaxableAmount || 0;
        const scaled = applySellerFundedDiscountToProductGst(g.items, before, g.productGstOnTop || 0, g.amount, groupDiscounts[i]);
        g.items = scaled.items;
        g.productsTaxableAmount = scaled.productsTaxableAmount;
        g.productGstOnTop = scaled.productGstOnTop;
        groupTaxableAdjustment[i] = Math.round((before - scaled.productsTaxableAmount) * 100) / 100;
      });
    }

    // Phase 8 — GST is no longer one blended pool allocated by amount-share across every
    // group regardless of type: a PRODUCT group already knows its own exact GST
    // (productGstOnTop, resolved per-item above) and uses that directly; only the SERVICE-
    // side flat-18% pool still needs pro-rata splitting, and only among SERVICE groups
    // (denominator = grossServiceAmount, not the combined subtotal — isolated now that
    // products are no longer part of this pool).
    // Bundle discount split across the bundle-eligible SERVICE groups only, proportional to
    // each one's eligible amount. Zero for every PRODUCT group and for any service that has no
    // related product in this cart.
    const groupBundleDiscount = allocateBundleDiscount(pricedGroups, bundleDiscount);
    // GST pool split on each booking's amount after its OWN bundle discount, so a service that
    // got no bundle discount keeps its full GST (identical to before whenever no bundle applies).
    const serviceGroupIndices = pricedGroups.map((_, i) => i).filter((i) => pricedGroups[i].type === 'SERVICE');
    const svcGroupRates = serviceGroupIndices.map((i) => pricedGroups[i].serviceGstRatePercent ?? SERVICE_GST_FALLBACK_RATE);
    const gstBase = (i: number) => Math.max(0, pricedGroups[i].amount - groupBundleDiscount[i]);
    const gstWeights = svcGroupRates.every((r) => r === svcGroupRates[0])
      ? serviceGroupIndices.map((i) => gstBase(i))
      : serviceGroupIndices.map((i, k) => gstBase(i) * svcGroupRates[k]);
    const serviceGstShares = allocateAcrossGroups(gstWeights, gstWeights.reduce((sum, w) => sum + w, 0), serviceGstAmount);
    const groupGst = pricedGroups.map((g, i) => {
      if (g.type === 'PRODUCT') return g.productGstOnTop || 0;
      if (g.serviceGst != null) return g.serviceGst; // service models: priced per booking in priceCart()
      return serviceGstShares[serviceGroupIndices.indexOf(i)] || 0;
    });

    const groupWallet = allocateAcrossGroups(groupAmounts, subtotal, walletUsed);

    const masterOrderNumber = await this.generateMasterOrderNumber();
    const isGuest = !opts.customerId;

    let masterOrder: any, childOrders: any[];
    try {
      ({ masterOrder, childOrders } = await this.prisma.$transaction(async (tx) => {
      // Phase 8 (H-07) — atomic stock check/decrement for every PRODUCT line in this cart,
      // inside the same transaction as order creation: insufficient stock rolls back the
      // whole checkout, never a partially-created order.
      const productItemsForStock = pricedGroups
        .filter((g) => g.type === 'PRODUCT')
        .flatMap((g) => g.items.map((it) => ({ productId: it.productId!, quantity: it.quantity })));
      if (productItemsForStock.length) await reserveProductStock(tx, productItemsForStock);

      const masterOrder = await tx.masterOrder.create({
        data: {
          masterOrderNumber, customerId, addressId: resolvedAddressId,
          ...addressSnapshotFields(resolvedAddress),
          channel: dto.channel || BookingChannel.WEBSITE,
          status: confirmUpfront ? MasterOrderStatus.CONFIRMED : MasterOrderStatus.PENDING_PAYMENT,
          paymentStatus: PaymentStatus.PENDING,
          paymentMethod: confirmUpfront ? 'COD' : 'ONLINE',
          grossServiceAmount, grossProductAmount, subtotal,
          couponCode: dto.couponCode, couponDiscount, membershipDiscount,
          walletUsed, gstAmount, deliveryCharge, totalAmount,
          guestName: isGuest ? opts.guestName : undefined,
          guestPhone: isGuest ? opts.guestPhone : undefined,
          guestEmail: isGuest ? opts.guestEmail : undefined,
          customerGstin: dto.gstin || undefined,
          customerGstName: dto.gstBusinessName || undefined,
          idempotencyKey: dto.idempotencyKey || undefined,
        },
      });

      const childOrders: any[] = [];
      for (let i = 0; i < pricedGroups.length; i++) {
        const g = pricedGroups[i];
        // couponDiscount (the stored column) keeps its pre-existing meaning — membership +
        // coupon only. The bundle offer is kept as a separate amount (childBundleDiscount /
        // Order.bundleDiscountAmount) so a report reading Order.couponDiscount never silently
        // picks up a discount that was never a coupon; totalChildDiscount is only for the
        // customer-facing total and the allocation row below, both of which must reflect
        // every discount actually applied, combined.
        const childDiscount = groupDiscounts[i];
        const childBundleDiscount = groupBundleDiscount[i] || 0;
        const totalChildDiscount = childDiscount + childBundleDiscount;
        const childGst = groupGst[i];
        const childWallet = groupWallet[i];
        const childDelivery = groupDelivery[i];
        const serviceAmount = g.type === 'SERVICE' ? g.amount : 0;
        const productsAmount = g.type === 'PRODUCT' ? g.amount : 0;
        const childTotal = Math.max(0, g.amount - totalChildDiscount + (g.feesTotal || 0) + childGst + childDelivery.charge - childWallet);
        // A bundle's SERVICE child never gets a partner assigned at checkout — see the
        // dispatch-deferral loops below (confirmPayment()/switchToCod()/the COD branch here),
        // which skip RoutingService.route() for it, and ShipmentService.onShipmentDelivered()
        // (logistics.module.ts), which actually triggers it once every sibling PRODUCT child
        // in this same MasterOrder reaches COMPLETED.
        // Only a service actually in the bundle waits — an unrelated service in the same cart
        // dispatches normally.
        const deferDispatchForBundle = g.type === 'SERVICE' && (g.bundleEligibleAmount || 0) > 0;

        // A SERVICE group can now hold several services from the same category (Smart
        // Order Grouping) — sum each line's own commission for the order-level total, and
        // key the order's single serviceId/commissionRule* display fields off the first
        // line (matches every existing single-service read path unchanged; the full
        // per-service breakdown lives in serviceItems below regardless of count).
        let remontCommission = 0;
        let primaryRule: { commissionAmount: number; ruleId: string | null; ruleLabel: string } = {
          commissionAmount: 0, ruleId: null, ruleLabel: 'Product line — no commission',
        };
        if (g.type === 'SERVICE') {
          for (const it of g.items) {
            const c = commissionByService.get(it.serviceId!) || { commissionAmount: 0, ruleId: null, ruleLabel: 'No rule — ₹0' };
            remontCommission += c.commissionAmount;
          }
          primaryRule = commissionByService.get(g.items[0].serviceId!) || { commissionAmount: 0, ruleId: null, ruleLabel: 'No rule — ₹0' };
        } else if (g.productFees) {
          // Phase 7 — commission reuses the existing remontCommission/commissionRuleId/
          // commissionRuleLabel columns (so invoices.module.ts's already-proven "Marketplace
          // Commission" invoice line, which reads order.remontCommission, works unmodified).
          // Marketing/gateway/GST-on-fees have no equivalent scalar columns — they live only
          // in productFeeBreakdown below, merged with `delivery` at settlement time.
          remontCommission = g.productFees.commission.amount;
          primaryRule = { commissionAmount: remontCommission, ruleId: g.productFees.commission.ruleId, ruleLabel: g.productFees.commission.ruleLabel };
        }
        // Phase 8 — PRODUCT vendorPayout is computed off the taxable base, not the gross
        // (GST-inclusive) amount — GST collected isn't seller revenue to pay commission
        // against. No-op for an Excluded/0%-rated product, since productsTaxableAmount
        // equals productsAmount bit-for-bit there.
        const vendorPayout = g.type === 'SERVICE'
          ? serviceAmount - remontCommission
          : (g.productsTaxableAmount ?? productsAmount) - remontCommission - (g.productFees?.marketing.amount || 0) - (g.productFees?.gateway.amount || 0);
        const productFeeBreakdown = g.type === 'PRODUCT' && g.productFees
          ? { commission: g.productFees.commission, marketing: g.productFees.marketing, gateway: g.productFees.gateway, gstOnFees: g.productFees.gstOnFees }
          : undefined;
        const primaryServiceId = g.type === 'SERVICE' ? g.items[0].serviceId : undefined;
        const orderNumber = `REM-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
        const startOtp = g.type === 'SERVICE' ? Math.floor(1000 + Math.random() * 9000).toString() : undefined;
        const endOtp = g.type === 'SERVICE' ? Math.floor(1000 + Math.random() * 9000).toString() : undefined;

        const childOrder = await tx.order.create({
          data: {
            orderNumber, masterOrderId: masterOrder.id, customerId,
            type: g.type === 'SERVICE' ? OrderType.SERVICE : OrderType.PRODUCT,
            ...(g.type === 'PRODUCT' ? { stockReservedAt: new Date() } : {}),
            channel: dto.channel || BookingChannel.WEBSITE,
            serviceId: primaryServiceId,
            addressId: resolvedAddressId,
            ...addressSnapshotFields(resolvedAddress),
            slotStart: g.type === 'SERVICE' && dto.slotStart ? new Date(dto.slotStart) : null,
            slotEnd: g.type === 'SERVICE' && dto.slotEnd ? new Date(dto.slotEnd) : null,
            startOtp, endOtp,
            status: confirmUpfront ? OrderStatus.CONFIRMED : OrderStatus.PENDING_PAYMENT,
            paymentStatus: PaymentStatus.PENDING,
            // Every job knows how it is being paid (COD shipments, collections and reports read it).
            paymentMethod: confirmUpfront ? 'COD' : 'ONLINE',
            serviceAmount, productsAmount, subtotal: g.amount,
            productsTaxableAmount: g.type === 'PRODUCT' ? g.productsTaxableAmount : undefined,
            couponDiscount: childDiscount, gstAmount: childGst, walletUsed: childWallet,
            bundleDiscountPercent: childBundleDiscount > 0 ? bundleDiscountPercent : undefined,
            bundleDiscountAmount: childBundleDiscount,
            bundleDispatchDeferred: deferDispatchForBundle,
            deliveryTier: childDelivery.tier || undefined, deliveryCharge: childDelivery.charge,
            totalAmount: childTotal, remontCommission, vendorPayout,
            // the pricing engine's confirmed calculation (commission/partner share/GST split + rule IDs)
            ...(g.type === 'SERVICE' && g.snapshot ? { ...orderFieldsFromSnapshot(g.snapshot), gstAmount: childGst, isEmergency: !!(dto as any).emergency, commissionRuleId: g.snapshot.params.lines[0]?.commission.ruleId ?? null, commissionRuleLabel: g.snapshot.params.lines[0]?.commission.label ?? null } : {}),
            minimumChargeAdjustment: g.type === 'SERVICE' ? (g.minimumChargeAdjustment || 0) : 0,
            minimumChargeRuleId: g.type === 'SERVICE' ? (g.minimumChargeRuleId || undefined) : undefined,
            commissionRuleId: primaryRule.ruleId, commissionRuleLabel: primaryRule.ruleLabel,
            productFeeBreakdown: productFeeBreakdown as any,
            guestName: isGuest ? opts.guestName : undefined,
            guestPhone: isGuest ? opts.guestPhone : undefined,
            items: g.type === 'PRODUCT'
              ? { create: g.items.map((it) => ({
                  productId: it.productId!, quantity: it.quantity, unitPrice: it.unitPrice, totalPrice: it.totalPrice, vendorId: g.vendorId,
                  gstInclusive: it.gstInclusive, gstRatePercent: it.gstRatePercent, taxableValue: it.taxableValue, gstAmount: it.gstAmount,
                  ...(it.snapshot || {}),
                })) }
              : undefined,
            serviceItems: g.type === 'SERVICE'
              ? { create: g.items.map((it) => ({
                  serviceId: it.serviceId!, unitPrice: it.unitPrice, totalPrice: it.totalPrice, ...(it.snapshot || {}),
                  ...(it.measuredQuantity != null
                    ? { quantity: 1, measuredQuantity: it.measuredQuantity, unitType: it.unitType ?? null }
                    : { quantity: it.quantity }),
                })) }
              : undefined,
          },
        });
        await tx.orderTimeline.create({ data: { orderId: childOrder.id, status: childOrder.status } });
        // Phase 3 (C-02/C-03/M-04) — one allocation row per child Order, always (even with
        // zero discount), so "how was this order's discount funded and did it affect
        // GST/settlement" is a single, always-present lookup rather than something invoice/
        // settlement code has to re-derive from scratch each time. See buildDiscountAllocationData().
        await tx.orderDiscountAllocation.create({
          data: buildDiscountAllocationData({
            orderId: childOrder.id,
            couponId,
            sellerId: g.type === 'PRODUCT' ? g.vendorId : null,
            discountAmount: totalChildDiscount,
            fundingSource: couponFundedBy,
            isProductOrder: g.type === 'PRODUCT',
            taxableValueAdjustment: groupTaxableAdjustment[i],
          }),
        });
        if (g.type === 'SERVICE') {
          // One OTP pair per child Order (= one vendor visit), regardless of how many
          // grouped services that visit covers — logged individually here so a master
          // order with N distinct category visits has N separate audit trails.
          await writeOtpLog(tx, { orderId: childOrder.id, otpType: 'START', otp: startOtp!, action: 'GENERATED', requestedByRole: 'SYSTEM' });
          await writeOtpLog(tx, { orderId: childOrder.id, otpType: 'END', otp: endOtp!, action: 'GENERATED', requestedByRole: 'SYSTEM' });
        }
        childOrders.push(childOrder);
      }

      // The wallet portion is taken now, atomically with the order rows, for COD and ONLINE alike
      // (an insufficient balance rolls the whole checkout back). If an ONLINE cart is never paid
      // and gets cancelled, it is returned automatically (releaseUnpaidOrderWallet).
      if (walletUsed > 0) {
        await this.debitWalletForOrder(tx, customerId!, walletUsed, masterOrder.id, masterOrderNumber);
      }

      return { masterOrder, childOrders };
      }));
    } catch (e: any) {
      // Idempotency race: two concurrent requests carrying the same key can both pass the
      // up-front findUnique check above before either commits — the @unique constraint on
      // idempotencyKey is what actually arbitrates that race. The loser lands here and
      // returns the winner's order instead of surfacing a raw DB error.
      if (dto.idempotencyKey && e?.code === 'P2002' && Array.isArray(e?.meta?.target) && e.meta.target.includes('idempotencyKey')) {
        const existing = await this.prisma.masterOrder.findUnique({ where: { idempotencyKey: dto.idempotencyKey } });
        if (existing) return this.resumeCheckoutResponse(this.assertSameCheckoutOwner(existing, opts));
      }
      throw e;
    }

    if (couponId) await this.coupons.recordUsage(couponId, customerId, masterOrder.id, couponDiscount);
    if (dto.crmRef) this.crmSync?.notify(masterOrder.id, 'order.created', dto.crmRef);

    // Wallet: taken inside the checkout transaction above (COD and ONLINE).

    if (confirmUpfront) {
      for (const child of childOrders) {
        // A bundle's SERVICE child (bundleDispatchDeferred) never routes here — no partner
        // until every sibling PRODUCT child is delivered; see ShipmentService.
        // onShipmentDelivered() (logistics.module.ts) for where it actually happens.
        if (child.serviceId && !child.bundleDispatchDeferred) this.routing.route(child.id).catch((e) => this.logger.error(`Routing failed: ${e.message}`));
        // Phase 5 — a Shipment is no longer created right after payment; the seller must
        // accept -> process -> mark ready-for-pickup first (ProductVendorsService,
        // vendors.module.ts), which is what actually calls ShipmentService.createShipmentForOrder().
        // This just opens the seller-processing window. Never allowed to fail or delay the
        // checkout response; totalAmount/the response below are computed before this and are
        // never touched by it.
        if (child.type === OrderType.PRODUCT) this.openSellerFulfillmentWindow(child.id).catch((e) => this.logger.error(`Seller fulfillment window open failed: ${e.message}`));
      }
      return { masterOrderNumber: masterOrder.masterOrderNumber, masterOrderId: masterOrder.id, totalAmount, paymentMethod: 'COD', isCOD: true, isBundleOrder, bundleDiscountPercent, bundleDiscount };
    }

    const frontendUrl = process.env.FRONTEND_URL || 'https://remont.in';
    const payOrder: any = await this.payments.initiatePayment(customerId, totalAmount, masterOrder.id, frontendUrl);

    if (payOrder.gateway === 'PHONEPE') {
      return {
        masterOrderNumber: masterOrder.masterOrderNumber, masterOrderId: masterOrder.id, totalAmount,
        paymentMethod: 'ONLINE', isCOD: false, requiresPayment: true,
        gateway: 'PHONEPE', redirectUrl: payOrder.redirectUrl, txId: payOrder.txId,
        isBundleOrder, bundleDiscountPercent, bundleDiscount,
      };
    }
    return {
      masterOrderNumber: masterOrder.masterOrderNumber, masterOrderId: masterOrder.id, totalAmount,
      paymentMethod: 'ONLINE', isCOD: false, requiresPayment: true,
      gateway: 'RAZORPAY', gatewayOrderId: payOrder.gatewayOrderId, razorpayKeyId: payOrder.keyId, txId: payOrder.txId,
      isBundleOrder, bundleDiscountPercent, bundleDiscount,
    };
  }

  // Idempotency (M-06) — the response checkout() builds for a MasterOrder that already
  // exists under the idempotency key just submitted; never creates a second MasterOrder/
  // Order row. COD orders are CONFIRMED immediately at creation (no separate pay step), so
  // reaching this for one just means "nothing more to do." An ONLINE order still
  // PENDING_PAYMENT needs a fresh gateway order to resume payment (Razorpay/PhonePe orders
  // aren't themselves reusable) — bound to this SAME existing MasterOrder.
  /** A retried checkout key may only resume the SAME customer's cart — never reveal another's. */
  private assertSameCheckoutOwner<T extends { customerId: string; guestPhone?: string | null }>(existing: T, opts: CheckoutOpts): T {
    const same = opts.customerId ? existing.customerId === opts.customerId : !!opts.guestPhone && existing.guestPhone === opts.guestPhone;
    if (!same) throw new ConflictException('This checkout request key is already used for a different order');
    return existing;
  }

  private async resumeCheckoutResponse(masterOrder: { id: string; masterOrderNumber: string; totalAmount: any; status: string; customerId: string }) {
    if (masterOrder.status !== MasterOrderStatus.PENDING_PAYMENT) {
      return { masterOrderNumber: masterOrder.masterOrderNumber, masterOrderId: masterOrder.id, totalAmount: Number(masterOrder.totalAmount), paymentMethod: 'COD', isCOD: true, alreadyProcessed: true };
    }
    const frontendUrl = process.env.FRONTEND_URL || 'https://remont.in';
    const payOrder: any = await this.payments.initiatePayment(masterOrder.customerId, Number(masterOrder.totalAmount), masterOrder.id, frontendUrl);
    if (payOrder.gateway === 'PHONEPE') {
      return {
        masterOrderNumber: masterOrder.masterOrderNumber, masterOrderId: masterOrder.id, totalAmount: Number(masterOrder.totalAmount),
        paymentMethod: 'ONLINE', isCOD: false, requiresPayment: true,
        gateway: 'PHONEPE', redirectUrl: payOrder.redirectUrl, txId: payOrder.txId,
      };
    }
    return {
      masterOrderNumber: masterOrder.masterOrderNumber, masterOrderId: masterOrder.id, totalAmount: Number(masterOrder.totalAmount),
      paymentMethod: 'ONLINE', isCOD: false, requiresPayment: true,
      gateway: 'RAZORPAY', gatewayOrderId: payOrder.gatewayOrderId, razorpayKeyId: payOrder.keyId, txId: payOrder.txId,
    };
  }

  // Mirrors OrdersService.confirmPayment()'s exact HMAC-reverify + idempotency pattern,
  // then cascades PAID/CONFIRMED down to every child order and dispatches each service
  // child exactly as a standalone order would be dispatched today.
  async confirmPayment(masterOrderId: string, paymentId: string, gatewayOrderId?: string, signature?: string, callerUserId?: string) {
    const existing = await this.prisma.masterOrder.findUnique({ where: { id: masterOrderId }, include: { childOrders: true } });
    if (!existing) throw new NotFoundException('Master order not found');

    // PAYMENT SECURITY — authorization: only applies when called from the JWT-authenticated
    // controller (callerUserId passed in). The public/guest confirm-payment route has no
    // login to check against and is unaffected — same "guest-safe" design used elsewhere.
    if (callerUserId && existing.customerId !== callerUserId) {
      throw new ForbiddenException();
    }

    if (existing.paymentStatus === 'PAID') return existing; // idempotent
    if (existing.status !== MasterOrderStatus.PENDING_PAYMENT) {
      throw new BadRequestException('Order cannot be confirmed in its current state');
    }

    let verifiedGatewayOrderId: string;
    if (gatewayOrderId && signature) {
      if (!this.payments.verifyPaymentSignature(gatewayOrderId, paymentId, signature)) throw new BadRequestException('Invalid payment signature');
      // A lost PaymentTransaction is rebuilt from the Razorpay order's own notes (only when they
      // name THIS cart and its owner) instead of leaving a paid cart unconfirmable.
      const linkedTx = await this.prisma.paymentTransaction.findFirst({ where: { gatewayOrderId, orderId: masterOrderId } })
        ?? await this.payments.recoverTransactionFromGateway(gatewayOrderId, masterOrderId);
      if (!linkedTx) throw new BadRequestException('Payment does not belong to this order');
      verifiedGatewayOrderId = gatewayOrderId;
    } else {
      // Fallback: require a pre-verified PaymentTransaction (set by webhook or /payments/verify)
      // for this EXACT paymentId, linked to this master order — not just any PAID row on it.
      const tx = await this.prisma.paymentTransaction.findFirst({
        where: { orderId: masterOrderId, status: 'PAID', gatewayPaymentId: paymentId },
      });
      if (!tx || !tx.gatewayOrderId) throw new BadRequestException('Payment not verified. Contact support.');
      verifiedGatewayOrderId = tx.gatewayOrderId;
    }

    // PAYMENT SECURITY — a valid signature only proves *a* payment happened; it never proves
    // it covers this master order's real price. Re-derive what Razorpay actually captured for
    // this exact payment (never the client-supplied amount, never our own locally-stored
    // PaymentTransaction.amount) and compare against the master order's server-side total —
    // only once this passes may PAID/CONFIRMED cascade to the child orders and dispatch below.
    const capturedAmount = await this.payments.getVerifiedCapturedAmount(verifiedGatewayOrderId, paymentId);
    if (capturedAmount + 0.01 < Number(existing.totalAmount)) {
      throw new BadRequestException('Payment amount does not cover the order total. Please contact support.');
    }

    // The verified gateway row is PAID (the callback used to leave it PENDING without the webhook).
    await this.prisma.paymentTransaction.updateMany({
      where: { orderId: masterOrderId, gatewayOrderId: verifiedGatewayOrderId, status: { not: 'PAID' } },
      data: { status: 'PAID', gatewayPaymentId: paymentId },
    });
    // Exactly one confirmation wins: the PENDING_PAYMENT → CONFIRMED claim is a conditional update,
    // so a retried or concurrent confirm (browser callback + webhook-driven retry, double click)
    // can never cascade or debit the wallet a second time. The wallet portion — only checked at
    // checkout, never taken — is debited from the order's own customer in the same transaction.
    const won = await this.prisma.$transaction(async (tx) => {
      const claim = await tx.masterOrder.updateMany({
        where: { id: masterOrderId, status: MasterOrderStatus.PENDING_PAYMENT, paymentStatus: { not: 'PAID' } },
        data: { paymentId, paymentStatus: 'PAID', status: MasterOrderStatus.CONFIRMED },
      });
      if (claim.count !== 1) return false;
      for (const child of existing.childOrders) {
        // The cart payment lives on the master order; each job records its own verified share
        // (its total at this moment), which is what its balance/collection/earnings read.
        await tx.order.update({
          where: { id: child.id },
          data: { paymentId, paymentStatus: 'PAID', paymentMethod: 'ONLINE', cartPaidAmount: child.totalAmount, status: OrderStatus.CONFIRMED },
        });
        await tx.orderTimeline.create({ data: { orderId: child.id, status: OrderStatus.CONFIRMED } });
      }
      // Orders created before wallet-at-checkout only reserved their wallet portion: take it now.
      if (Number(existing.walletUsed) > 0) {
        const taken = await tx.walletTransaction.findFirst({ where: { userId: existing.customerId, type: 'DEBIT', reason: 'ORDER_PAYMENT', orderId: existing.id }, select: { id: true } });
        if (!taken) await this.debitWalletForOrder(tx, existing.customerId, Number(existing.walletUsed), existing.id, existing.masterOrderNumber);
      }
      return true;
    });
    if (!won) return this.prisma.masterOrder.findUnique({ where: { id: masterOrderId }, include: { childOrders: true } });

    for (const child of existing.childOrders) {
      // A bundle's SERVICE child (bundleDispatchDeferred) never routes here — see the
      // matching comment at the COD branch above.
      if (child.serviceId && !child.bundleDispatchDeferred) this.routing.route(child.id).catch((e) => this.logger.error(`Routing failed: ${e.message}`));
      if (child.type === OrderType.PRODUCT) this.openSellerFulfillmentWindow(child.id).catch((e) => this.logger.error(`Seller fulfillment window open failed: ${e.message}`));
    }

    this.notifyPaymentSuccess(existing).catch(() => {});
    this.crmSync?.notify(masterOrderId, 'order.paid');
    return this.prisma.masterOrder.findUnique({ where: { id: masterOrderId }, include: { childOrders: true } });
  }

  /** Razorpay webhook capture for a cart: same verified, once-only confirmation as the callback. */
  @OnEvent('payment.order.captured', { async: true })
  async onMasterPaymentCaptured(p: { orderId?: string | null; gatewayPaymentId: string }) {
    if (!p?.orderId) return;
    const mo = await this.prisma.masterOrder.findUnique({ where: { id: p.orderId }, select: { id: true, paymentStatus: true } });
    if (!mo || mo.paymentStatus === 'PAID') return;
    await this.confirmPayment(mo.id, p.gatewayPaymentId).catch((e) => this.logger.warn(`Webhook cart confirmation ${mo.id}: ${e.message}`));
  }

  private async notifyPaymentSuccess(mo: { id: string; customerId: string; guestPhone: string | null; masterOrderNumber: string; totalAmount: any }) {
    const phone = mo.guestPhone || (await this.prisma.user.findUnique({ where: { id: mo.customerId }, select: { phone: true } }))?.phone;
    if (!phone) return;
    await this.paymentNotify.paymentSuccess(mo.customerId, phone, mo.masterOrderNumber, Number(mo.totalAmount), mo.id);
  }

  /**
   * Re-initiates a gateway payment for an existing, still-unpaid Master Order — mirrors
   * OrdersService.retryPayment() exactly (guest-safe phone check, PAID/locked-status
   * guards, never creates a new order or child orders), just against the master total
   * instead of one child's. Only valid while the whole checkout is still awaiting its
   * first payment — once CONFIRMED (COD or already paid), this no longer applies.
   */
  async retryPayment(masterOrderId: string, phone: string) {
    const mo = await this.prisma.masterOrder.findUnique({ where: { id: masterOrderId } });
    if (!mo) throw new NotFoundException('Order not found');
    const owner = mo.guestPhone || (await this.prisma.user.findUnique({ where: { id: mo.customerId }, select: { phone: true } }))?.phone;
    if (owner && owner !== phone) throw new ForbiddenException('Phone number does not match this order');
    if (mo.paymentStatus === 'PAID') throw new BadRequestException('Order is already paid');
    if (mo.status !== MasterOrderStatus.PENDING_PAYMENT) {
      throw new BadRequestException('Payment can no longer be changed for this order');
    }

    const frontendUrl = process.env.FRONTEND_URL || 'https://remont.in';
    const payOrder: any = await this.payments.initiatePayment(mo.customerId, Number(mo.totalAmount), mo.id, frontendUrl);
    return {
      masterOrderId: mo.id, masterOrderNumber: mo.masterOrderNumber, totalAmount: mo.totalAmount,
      gateway: payOrder.gateway, gatewayOrderId: payOrder.gatewayOrderId, razorpayKeyId: payOrder.keyId,
      redirectUrl: payOrder.redirectUrl, txId: payOrder.txId,
    };
  }

  /**
   * The reverse of retryPayment(): a Master Order booked Online that never got paid can
   * switch the WHOLE checkout to Cash on Delivery instead of endlessly retrying the same
   * gateway — cascades to every child order in one transaction (mirrors confirmPayment()'s
   * cascade pattern). Blocked if ANY grouped service is ONLINE_ONLY, exactly like a fresh
   * COD checkout would be (resolveCheckoutPaymentOptions is the single source of truth for
   * both).
   */
  async switchToCod(masterOrderId: string, phone: string) {
    const existing = await this.prisma.masterOrder.findUnique({
      where: { id: masterOrderId },
      include: { childOrders: { include: { service: true } } },
    });
    if (!existing) throw new NotFoundException('Order not found');
    const owner = existing.guestPhone || (await this.prisma.user.findUnique({ where: { id: existing.customerId }, select: { phone: true } }))?.phone;
    if (owner && owner !== phone) throw new ForbiddenException('Phone number does not match this order');
    if (existing.paymentStatus === 'PAID') throw new BadRequestException('Order is already paid online');
    if (existing.status !== MasterOrderStatus.PENDING_PAYMENT) {
      throw new BadRequestException('Order has already moved past payment — cannot switch to Cash on Delivery now');
    }

    const services = existing.childOrders.map((c) => c.service).filter(Boolean) as { name: string; paymentMode: string }[];
    const options = resolveCheckoutPaymentOptions(services);
    if (!options.cod) {
      throw new BadRequestException(`${options.codBlockedBy} requires online payment — Cash on Delivery isn't available for this order.`);
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.masterOrder.update({ where: { id: masterOrderId }, data: { status: MasterOrderStatus.CONFIRMED, paymentMethod: 'COD' } });
      for (const child of existing.childOrders) {
        await tx.order.update({ where: { id: child.id }, data: { status: OrderStatus.CONFIRMED, paymentMethod: 'COD' } });
        await writeOrderTimeline(tx, { orderId: child.id, status: OrderStatus.CONFIRMED, note: 'Switched from Online to Cash on Delivery' });
      }
    });

    for (const child of existing.childOrders) {
      // A bundle's SERVICE child (bundleDispatchDeferred) never routes here — see the
      // matching comment at the COD branch above.
      if (child.serviceId && !child.bundleDispatchDeferred) this.routing.route(child.id).catch((e) => this.logger.error(`Routing failed: ${e.message}`));
    }

    this.crmSync?.notify(masterOrderId, 'order.confirmed');
    return this.prisma.masterOrder.findUnique({ where: { id: masterOrderId }, include: { childOrders: true } });
  }

  async findMine(customerId: string) {
    const orders = await this.prisma.masterOrder.findMany({
      // An online payment that was never completed is not an order: it is never listed to the customer.
      where: { customerId, NOT: { paymentMethod: 'ONLINE', paymentStatus: { in: ['PENDING', 'INITIATED', 'FAILED', 'CANCELLED'] }, status: { in: ['PENDING_PAYMENT', 'CANCELLED'] } } },
      include: {
        address: true,
        childOrders: {
          include: {
            service: true, items: { include: { product: true } },
            serviceItems: { include: { service: true } },
            delivery: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    return orders.map((o) => ({ ...o, progress: deriveMasterProgress(o.childOrders.map((c) => c.status)) }));
  }

  async findById(id: string, requesterId: string, requesterRole: UserRole) {
    const mo = await this.detailQuery(id);
    if (!mo) throw new NotFoundException('Master order not found');
    const isOwner = mo.customerId === requesterId;
    const isStaff = requesterRole === UserRole.ADMIN || requesterRole === UserRole.SUPER_ADMIN;
    if (!isOwner && !isStaff) throw new ForbiddenException();
    return { ...mo, progress: deriveMasterProgress(mo.childOrders.map((c) => c.status)) };
  }

  async trackByNumber(masterOrderNumber: string, phone: string) {
    const mo = await this.prisma.masterOrder.findUnique({
      where: { masterOrderNumber },
      include: {
        address: true,
        customer: { select: { phone: true } },
        childOrders: {
          include: {
            service: true, vendor: { select: { ...CUSTOMER_PARTNER_SELECT, businessName: true } },
            items: { include: { product: true } },
            serviceItems: { include: { service: true } },
          },
        },
      },
    });
    if (!mo) throw new NotFoundException('Order not found');
    const ownerPhone = mo.guestPhone || mo.customer?.phone;
    if (ownerPhone && ownerPhone !== phone) throw new ForbiddenException('Access denied');
    // No OTPs on this public route: the assigned technician knows the order number and the phone.
    const childOrders = mo.childOrders.map(({ startOtp, endOtp, ...child }) => child);
    return { ...mo, childOrders, progress: deriveMasterProgress(mo.childOrders.map((c) => c.status)) };
  }

  async adminList(opts: { status?: string; q?: string; limit?: number; offset?: number }) {
    const orders = await this.prisma.masterOrder.findMany({
      where: {
        ...(opts.status ? { status: opts.status as any } : {}),
        ...(opts.q ? {
          OR: [
            { masterOrderNumber: { contains: opts.q, mode: 'insensitive' as const } },
            { customer: { name: { contains: opts.q, mode: 'insensitive' as const } } },
            { customer: { phone: { contains: opts.q } } },
          ],
        } : {}),
      },
      include: {
        customer: { select: { name: true, phone: true } },
        childOrders: { select: { id: true, orderNumber: true, type: true, status: true, totalAmount: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: opts.limit || 50,
      skip: opts.offset || 0,
    });
    return orders.map((o) => ({ ...o, progress: deriveMasterProgress(o.childOrders.map((c) => c.status)) }));
  }

  async adminGetById(id: string) {
    const mo = await this.detailQuery(id);
    if (!mo) throw new NotFoundException('Master order not found');
    return { ...mo, progress: deriveMasterProgress(mo.childOrders.map((c) => c.status)) };
  }

  private detailQuery(id: string) {
    return this.prisma.masterOrder.findUnique({
      where: { id },
      include: {
        address: true,
        customer: { select: { name: true, phone: true } },
        childOrders: {
          include: {
            service: true, vendor: { select: { ...CUSTOMER_PARTNER_SELECT, businessName: true } },
            items: { include: { product: { include: { vendor: { select: { businessName: true } } } } } },
            serviceItems: { include: { service: true } },
            invoice: true, delivery: true,
            // Phase 5 — admin delivery/COD visibility (frontend/admin/master-orders.html).
            shipment: { include: { deliveryPartner: { select: { id: true, user: { select: { name: true, phone: true } } } } } },
            timeline: { orderBy: { createdAt: 'asc' } },
          },
        },
      },
    });
  }
}

// ─── Controllers ───

@ApiTags('Master Orders')
@ApiBearerAuth() @UseGuards(JwtAuthGuard)
@Controller('master-orders')
export class MasterOrdersController {
  constructor(private masterOrders: MasterOrdersService, private authz: AuthorizedPersonService) {}

  @Post()
  async checkout(@CurrentUser() u: JwtPayload, @Body() dto: AuthMasterCheckoutDto) {
    const { authorizedPerson, ...checkoutDto } = dto;
    if (authorizedPerson) this.authz.assertValid(authorizedPerson);
    const res: any = await this.masterOrders.checkout(checkoutDto as CreateMasterOrderDto, { customerId: u.sub, paymentMethod: dto.paymentMethod });
    return this.authz.attachSafely(res, { masterOrderId: res?.masterOrderId }, authorizedPerson);
  }

  // Same pricing as POST /master-orders, nothing created.
  @Post('quote')
  quote(@CurrentUser() u: JwtPayload, @Body() dto: CreateMasterOrderDto) {
    return this.masterOrders.quote(dto, { customerId: u.sub });
  }

  @Post(':id/confirm-payment')
  confirmPayment(@CurrentUser() u: JwtPayload, @Param('id') id: string, @Body() b: { paymentId: string; gatewayOrderId?: string; signature?: string }) {
    return this.masterOrders.confirmPayment(id, b.paymentId, b.gatewayOrderId, b.signature, u.sub);
  }

  @Get('mine')
  mine(@CurrentUser() u: JwtPayload) { return this.masterOrders.findMine(u.sub); }

  @Get(':id')
  detail(@CurrentUser() u: JwtPayload, @Param('id') id: string) {
    return this.masterOrders.findById(id, u.sub, u.role);
  }
}

@ApiTags('Master Orders')
@Controller('master-orders/public')
export class PublicMasterOrderController {
  constructor(private masterOrders: MasterOrdersService, private authz: AuthorizedPersonService) {}

  // Same pricing as POST /master-orders/public/checkout, nothing created.
  @Public() @Post('quote')
  quote(@Body() dto: PublicMasterQuoteDto) {
    const quoteDto: CreateMasterOrderDto = {
      items: dto.items, couponCode: dto.couponCode, city: dto.city, slotStart: dto.slotStart, emergency: dto.emergency,
      inlineAddress: dto.fullAddress || dto.latitude != null
        ? { fullAddress: dto.fullAddress || '', city: dto.city, state: dto.state, pincode: dto.pincode, latitude: dto.latitude, longitude: dto.longitude }
        : undefined,
    };
    // `phone` is still accepted (API-compatible) but deliberately not used — see quote().
    return this.masterOrders.quote(quoteDto, {});
  }

  // Optional login. With a valid token the order belongs to THAT account (identity from the
  // verified JWT — the submitted name/phone never select an account) and its wallet may be used.
  // Without a token this is a guest checkout: no wallet. An invalid/expired token → 401.
  @Public() @UseGuards(OptionalJwtAuthGuard) @Post('checkout')
  async checkout(@CurrentUser() u: JwtPayload | undefined, @Body() dto: PublicMasterCheckoutDto) {
    if (!u && (dto.walletAmount || 0) > 0) {
      throw new UnauthorizedException('Please log in to pay with your Remont wallet');
    }
    if (dto.authorizedPerson) this.authz.assertValid(dto.authorizedPerson);
    const items = dto.items;
    const checkoutDto: CreateMasterOrderDto = {
      items, channel: dto.channel, couponCode: dto.couponCode,
      walletAmount: dto.walletAmount, gstin: dto.gstin, gstBusinessName: dto.gstBusinessName,
      idempotencyKey: dto.idempotencyKey, crmRef: dto.crmRef, emergency: dto.emergency,
      // An order placed from a CRM WhatsApp cart link is a WhatsApp-channel order.
      ...(dto.crmRef ? { channel: BookingChannel.WHATSAPP } : {}),
      slotStart: dto.slotStart, slotEnd: dto.slotEnd, city: dto.city,
      inlineAddress: {
        fullAddress: dto.fullAddress, city: dto.city, state: dto.state, pincode: dto.pincode,
        latitude: dto.latitude, longitude: dto.longitude,
      },
    };
    const res: any = u
      ? await this.masterOrders.checkout(checkoutDto, { customerId: u.sub, paymentMethod: dto.paymentMethod })
      : await this.masterOrders.checkout(checkoutDto, {
      guestName: dto.name, guestPhone: dto.phone, guestEmail: dto.email, paymentMethod: dto.paymentMethod,
    });
    return this.authz.attachSafely(res, { masterOrderId: res?.masterOrderId }, dto.authorizedPerson);
  }

  @Public() @Post('confirm-payment')
  confirmPayment(@Body() b: { dbOrderId: string; gatewayOrderId: string; paymentId: string; signature: string }) {
    return this.masterOrders.confirmPayment(b.dbOrderId, b.paymentId, b.gatewayOrderId, b.signature);
  }

  // Retry a failed/abandoned payment for the whole checkout — never creates a new order.
  // Phone-verified since guests have no JWT. Mirrors orders/public/:id/retry-payment.
  @Public() @Post(':id/retry-payment')
  retryPayment(@Param('id') id: string, @Body() b: { phone: string }) {
    return this.masterOrders.retryPayment(id, b.phone);
  }

  // The reverse of retry-payment: a checkout booked Online that never got paid can switch
  // the whole cart to Cash on Delivery. Mirrors orders/public/:id/switch-to-cod.
  @Public() @Post(':id/switch-to-cod')
  switchToCod(@Param('id') id: string, @Body() b: { phone: string }) {
    return this.masterOrders.switchToCod(id, b.phone);
  }

  @Public() @Get('track/:masterOrderNumber')
  track(@Param('masterOrderNumber') num: string, @Query('phone') phone: string) {
    return this.masterOrders.trackByNumber(num, phone);
  }
}

// ─── Module ───
@Module({
  imports: [CouponsModule, MembershipsModule, CitiesModule, PaymentsModule, OrdersModule, PaymentNotificationsModule, LogisticsModule, CrmSyncModule, AuthorizedPersonModule],
  // PublicMasterOrderController MUST be registered before MasterOrdersController —
  // Express/Nest matches routes in registration order, and MasterOrdersController's
  // POST /master-orders/:id/confirm-payment (a wildcard :id) would otherwise swallow
  // POST /master-orders/public/confirm-payment first (treating "public" as the :id),
  // routing public/guest requests into the JWT-guarded handler and rejecting them with
  // a 401 before they ever reach the intended public one. Found via a live end-to-end
  // Razorpay confirm-payment test, not by inspection.
  controllers: [PublicMasterOrderController, MasterOrdersController],
  providers: [MasterOrdersService, StockHoldExpiryService],
  exports: [MasterOrdersService],
})
export class MasterOrdersModule {}
