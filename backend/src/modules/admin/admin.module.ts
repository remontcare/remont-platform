import {
  Module, Injectable, Controller, Get, Post, Patch, Delete, Body, Param, Query, Res, UseGuards,
  NotFoundException, BadRequestException, ForbiddenException, Logger, Optional, Req,
  BadGatewayException, ServiceUnavailableException,
} from '@nestjs/common';
import type { Response } from 'express';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsString, IsPhoneNumber, IsOptional } from 'class-validator';
import { UserRole, VendorStatus, OrderStatus, DeleteTargetType, SettlementMode, MediaEntityType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.module';
import { JwtAuthGuard, RolesGuard, Roles, CurrentUser, JwtPayload, slugify, logAudit, writeOrderTimeline, resolveCommission, resolveServiceRule, type ServiceRuleTypeValue, priceServiceBooking, resolveProductFee, haversineKm, isValidIndiaCoords, isVendorLocationEligible, boundingBoxForRadius, MAX_DISPATCH_RADIUS_KM, normalizeSkillKey, NOT_FROZEN_MEMBER_FILTER, resolveBillingTransactionType, ARRIVAL_RESET_DATA, releaseUnpaidOrderWallet, releaseProductStock, vendorAllowedForOrder, priceServiceBookingSnapshot, orderFieldsFromSnapshot, resolveServicePricingParams, computeServicePricing, resolveBookingMinimumCharge, applyBookingMinimum, pricingEngineEnabled, PRICING_ENGINE_SETTING, EXTRA_WORK_ITEM_PUBLIC_SELECT } from '../../common';
import { isReviewOrder } from '../../common/review-account';
import { anonymizeCustomer } from '../../common/account-deletion';
import { ProductLedgerService, ProductLedgerModule } from '../product-ledger/product-ledger.module';
import { parseAiJson } from '../ai-agent/openai-client';
import { AiBudgetRefusedError, AiLimitsModule, AiLimitsService, completeWithinBudget } from '../ai-agent/ai-limits';
import {
  ServiceDetailsAiInput, ServiceDetailsAiResult, InvalidServiceDetailsAiOutput,
  normalizeServiceDetailsInput, buildServiceDetailsMessages, validateServiceDetailsAiOutput,
} from './service-details-ai';
import { PaymentsService, PaymentsModule } from '../payments/payments.module';
import { MasterOrdersService, MasterOrdersModule } from '../master-orders/master-orders.module';
import { SettlementsService, SettlementsModule } from '../settlements/settlements.module';
import { CitiesService, CitiesModule } from '../cities/cities.module';
import { PartnerLedgerService, PartnerLedgerModule } from '../partner-ledger/partner-ledger.module';
import { InvoicesService, InvoicesModule } from '../invoices/invoices.module';
import { CrmService, CrmModule } from '../crm/crm.module';
import { ShipmentService, LogisticsModule } from '../logistics/logistics.module';
import { ReturnsService, ReturnsModule } from '../returns/returns.module';
import { WarrantyService, WarrantyModule } from '../warranty/warranty.module';
import { MediaModule } from '../media/media.module';
import { MediaService } from '../media/media.service';
import { assertNoNewInlineImages, containsInlineImage, requestIp } from '../media/media.policy';
import { AiImagesModule } from '../ai-images/ai-images.module';
import { AiImageRequest, AiImageService } from '../ai-images/ai-image.service';
import { INTEGRATION_GROUPS, isMasked, isSecretSettingKey, maskSecret } from './integration-secrets';

/** Actor for linking admin-saved records to their media — admins may link any READY media. */
const ADMIN_MEDIA_ACTOR = { role: UserRole.ADMIN };

/** True when a create/update payload carries at least one of the given image fields. */
function touchesAny(data: any, fields: string[]): boolean {
  return !!data && fields.some((f) => data[f] !== undefined);
}

// Variant membership changes only through the catalog-variants endpoints, which validate it;
// the generic service/product forms must never link, unlink or re-key a variant.
function withoutVariantFields<T extends Record<string, any>>(data: T): T {
  const { variantGroupId, variantOptions, variantSortOrder, variantGroup, ...rest } = (data || {}) as any;
  return rest;
}

// Validated like auth.module.ts's SendOtpDto/VerifyOtpDto — this endpoint creates a User row
// that must be able to log in via the real OTP flow, so an invalid phone must be rejected up
// front rather than silently creating a seller who can never log in.
export class CreateProductVendorDto {
  @IsString() @IsPhoneNumber('IN') phone: string;
  @IsString() name: string;
  @IsString() businessName: string;
  @IsOptional() @IsString() gstNumber?: string;
  @IsOptional() @IsString() city?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsString() pickupAddress?: string;
}

export class UpdateProductVendorDto {
  @IsOptional() @IsString() businessName?: string;
  @IsOptional() @IsString() gstNumber?: string;
  @IsOptional() @IsString() city?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsString() pickupAddress?: string;
}

const COMMISSION_RULE_TYPES = ['COMMISSION', 'MINIMUM_CHARGE', 'CANCELLATION_CHARGE', 'ADDITIONAL_FEE'] as const;

/** ServiceCategory.serviceModel: who supplies the category's services (fixes checkout pricing). */
function assertServiceModel(data: any) {
  if (data?.serviceModel !== undefined && !['IN_HOUSE', 'PARTNER_MARKETPLACE'].includes(data.serviceModel)) {
    throw new BadRequestException('serviceModel must be IN_HOUSE or PARTNER_MARKETPLACE');
  }
  if (data?.partnerGstProfile !== undefined && !['UNREGISTERED_ONLY', 'REGISTERED_ONLY'].includes(data.partnerGstProfile)) {
    throw new BadRequestException('partnerGstProfile must be UNREGISTERED_ONLY or REGISTERED_ONLY');
  }
}

@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);
  private readonly openaiKey: string;
  private readonly openaiModel: string;

  constructor(private prisma: PrismaService, private config: ConfigService, private payments: PaymentsService, private settlements: SettlementsService, private cities: CitiesService, private events: EventEmitter2, private ledger: PartnerLedgerService, private invoices: InvoicesService, private crm: CrmService, private shipments: ShipmentService, private returns: ReturnsService, private warranty: WarrantyService, private productLedger: ProductLedgerService, @Optional() private media?: MediaService, @Optional() private aiLimits?: AiLimitsService) {
    this.openaiKey = config.get('OPENAI_API_KEY', '');
    this.openaiModel = config.get('OPENAI_MODEL', 'gpt-4o-mini');
  }

  // ─── Central media (backward-compatible URL columns) ────────────────
  // Image columns keep holding URLs, but those URLs now come from the central media pipeline
  // (backend/src/modules/media). A NEW base64 value is refused; a legacy one already on the
  // record may be re-sent unchanged (loadExisting is only queried when a data: URI is present,
  // so the normal path costs nothing). After a save that touched an image field, the record's
  // image URLs are linked to their Media rows — best-effort, never failing the save.

  private async guardInlineImages(incoming: unknown[], loadExisting: () => Promise<unknown>) {
    if (!containsInlineImage(...incoming)) return;
    assertNoNewInlineImages(incoming, await loadExisting());
  }

  private async linkMedia(entityType: MediaEntityType, entityId: string, ...urls: unknown[]) {
    await this.media?.linkByUrls({ entityType, entityId, urls, actor: ADMIN_MEDIA_ACTOR });
  }

  // ─── Dashboard stats ────────────────────────────────────────────────

  async globalStats() {
    const sod = new Date(); sod.setHours(0, 0, 0, 0);
    const yesterdayStart = new Date(sod); yesterdayStart.setDate(yesterdayStart.getDate() - 1);
    const som = new Date(); som.setDate(1); som.setHours(0, 0, 0, 0);
    // MTD-vs-MTD: compare "this month so far" against the SAME number of days into last
    // month, not last month's full total — otherwise a partial month always looks like a
    // decline against a complete one, which isn't a real trend, just a calendar artifact.
    const daysSoFarThisMonth = Math.floor((Date.now() - som.getTime()) / 86400000) + 1;
    const somLastMonth = new Date(som); somLastMonth.setMonth(somLastMonth.getMonth() - 1);
    const sameDayCutoffLastMonth = new Date(somLastMonth); sameDayCutoffLastMonth.setDate(sameDayCutoffLastMonth.getDate() + daysSoFarThisMonth);
    const monthAgo = new Date(); monthAgo.setDate(monthAgo.getDate() - 30);

    const [
      totalUsers, totalCustomers, totalServiceVendors, totalProductVendors,
      activeOnlineVendors, pendingVendorApprovals,
      todayOrders, todayGmv, mtdOrders, mtdGmv,
      activeAmc, totalLeads, conversions, totalCities,
      totalServices, totalProducts,
      yesterdayGmv, lastMonthSameSpanGmv,
      totalOrdersAllTime, customersMonthAgo, vendorsMonthAgo, productsMonthAgo, ordersMonthAgo,
    ] = await Promise.all([
      this.prisma.user.count(),
      this.prisma.user.count({ where: { role: UserRole.CUSTOMER } }),
      this.prisma.serviceVendor.count(),
      this.prisma.productVendor.count(),
      this.prisma.serviceVendor.count({ where: { isOnline: true, status: VendorStatus.ACTIVE } }),
      this.prisma.serviceVendor.count({ where: { status: VendorStatus.PENDING_VERIFICATION } }),
      this.prisma.order.count({ where: { createdAt: { gte: sod } } }),
      this.prisma.order.aggregate({ where: { createdAt: { gte: sod }, paymentStatus: 'PAID' }, _sum: { totalAmount: true } }),
      this.prisma.order.count({ where: { createdAt: { gte: som } } }),
      this.prisma.order.aggregate({ where: { createdAt: { gte: som }, paymentStatus: 'PAID' }, _sum: { totalAmount: true } }),
      this.prisma.amcSubscription.count({ where: { status: 'ACTIVE' } }),
      this.prisma.lead.count(),
      this.prisma.lead.count({ where: { status: 'CONVERTED' } }),
      this.prisma.city.count({ where: { isActive: true } }),
      this.prisma.service.count({ where: { isActive: true } }),
      this.prisma.product.count({ where: { isActive: true } }),
      this.prisma.order.aggregate({ where: { createdAt: { gte: yesterdayStart, lt: sod }, paymentStatus: 'PAID' }, _sum: { totalAmount: true } }),
      this.prisma.order.aggregate({ where: { createdAt: { gte: somLastMonth, lt: sameDayCutoffLastMonth }, paymentStatus: 'PAID' }, _sum: { totalAmount: true } }),
      this.prisma.order.count(),
      this.prisma.user.count({ where: { role: UserRole.CUSTOMER, createdAt: { lt: monthAgo } } }),
      this.prisma.serviceVendor.count({ where: { createdAt: { lt: monthAgo } } }),
      this.prisma.product.count({ where: { isActive: true, createdAt: { lt: monthAgo } } }),
      this.prisma.order.count({ where: { createdAt: { lt: monthAgo } } }),
    ]);

    // null (not 0) means "no baseline to compare against" — e.g. a brand-new platform with
    // zero orders a month ago has nothing to compute a meaningful % change from.
    const pct = (curr: number, prev: number): number | null => (prev > 0 ? Math.round(((curr - prev) / prev) * 1000) / 10 : null);

    return {
      users: { total: totalUsers, customers: totalCustomers },
      vendors: { service: totalServiceVendors, product: totalProductVendors, onlineNow: activeOnlineVendors, pendingApprovals: pendingVendorApprovals },
      orders: {
        today: { count: todayOrders, gmv: todayGmv._sum.totalAmount || 0 },
        thisMonth: { count: mtdOrders, gmv: mtdGmv._sum.totalAmount || 0 },
      },
      amc: { active: activeAmc },
      crm: { totalLeads, conversions, conversionRate: totalLeads > 0 ? ((conversions / totalLeads) * 100).toFixed(1) + '%' : '0%' },
      cities: { active: totalCities },
      catalog: { services: totalServices, products: totalProducts },
      // Real period-over-period trend %, used by the dashboard's metric cards — previously
      // those cards showed a hardcoded "↑ X%" regardless of actual data.
      trends: {
        todayRevenuePct: pct(Number(todayGmv._sum.totalAmount || 0), Number(yesterdayGmv._sum.totalAmount || 0)),
        monthRevenuePct: pct(Number(mtdGmv._sum.totalAmount || 0), Number(lastMonthSameSpanGmv._sum.totalAmount || 0)),
        // Total Orders/Customers/Partners/Products cards show cumulative all-time totals, so
        // their "trend" is cumulative growth vs the same total 30 days ago — not new-this-
        // month counts, which would be a different (and here, unlabeled) metric.
        ordersPct: pct(totalOrdersAllTime, ordersMonthAgo),
        customersPct: pct(totalCustomers, customersMonthAgo),
        partnersPct: pct(totalServiceVendors, vendorsMonthAgo),
        productsPct: pct(totalProducts, productsMonthAgo),
      },
    };
  }

  async getAnalytics(days = 30) {
    const since = new Date();
    since.setDate(since.getDate() - days);
    since.setHours(0, 0, 0, 0);

    const orders = await this.prisma.order.findMany({
      where: { createdAt: { gte: since } },
      select: { createdAt: true, totalAmount: true, paymentStatus: true, status: true },
      orderBy: { createdAt: 'asc' },
    });

    // Group by day
    const byDay: Record<string, { date: string; orders: number; revenue: number }> = {};
    for (let i = 0; i < days; i++) {
      const d = new Date(since);
      d.setDate(d.getDate() + i);
      const key = d.toISOString().slice(0, 10);
      byDay[key] = { date: key, orders: 0, revenue: 0 };
    }
    orders.forEach((o) => {
      const key = o.createdAt.toISOString().slice(0, 10);
      if (byDay[key]) {
        byDay[key].orders++;
        if (o.paymentStatus === 'PAID') byDay[key].revenue += Number(o.totalAmount || 0);
      }
    });

    // Order status breakdown
    const statusCounts: Record<string, number> = {};
    orders.forEach((o) => {
      statusCounts[o.status] = (statusCounts[o.status] || 0) + 1;
    });

    // "Top selling" must not count orders that never actually resulted in a sale.
    const sellableOrder = { status: { notIn: ['CANCELLED', 'REFUNDED'] as any[] } };

    // Top services
    const topServices = await this.prisma.order.groupBy({
      by: ['serviceId'],
      where: { createdAt: { gte: since }, serviceId: { not: null }, ...sellableOrder },
      _count: { id: true },
      _sum: { totalAmount: true },
      orderBy: { _count: { id: 'desc' } },
      take: 5,
    });
    const svcDetails = await Promise.all(
      topServices.map(async (t) => {
        const svc = t.serviceId ? await this.prisma.service.findUnique({ where: { id: t.serviceId }, select: { name: true } }) : null;
        return { name: svc?.name || 'Unknown', orders: t._count?.id || 0, revenue: Number(t._sum?.totalAmount || 0) };
      }),
    );

    // Top products
    const topProductsRaw = await this.prisma.orderItem.groupBy({
      by: ['productId'],
      where: { order: { createdAt: { gte: since }, ...sellableOrder } },
      _count: { id: true },
      _sum: { totalPrice: true, quantity: true },
      orderBy: { _count: { id: 'desc' } },
      take: 5,
    });
    const prodDetails = await Promise.all(
      topProductsRaw.map(async (t) => {
        const prod = await this.prisma.product.findUnique({ where: { id: t.productId }, select: { name: true } });
        return { name: prod?.name || 'Unknown', units: t._sum?.quantity || 0, revenue: Number(t._sum?.totalPrice || 0) };
      }),
    );

    return {
      daily: Object.values(byDay),
      statusBreakdown: statusCounts,
      topServices: svcDetails,
      topProducts: prodDetails,
      totalOrders: orders.length,
      totalRevenue: orders.filter(o => o.paymentStatus === 'PAID').reduce((s, o) => s + Number(o.totalAmount || 0), 0),
    };
  }

  // ─── Users ──────────────────────────────────────────────────────────

  async listUsers(opts: { role?: UserRole; q?: string; limit?: number; offset?: number }) {
    return this.prisma.user.findMany({
      where: {
        ...(opts.role ? { role: opts.role } : {}),
        ...(opts.q ? { OR: [
          { name: { contains: opts.q, mode: 'insensitive' } },
          { phone: { contains: opts.q } },
          { email: { contains: opts.q, mode: 'insensitive' } },
        ]} : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: opts.limit || 50,
      skip: opts.offset || 0,
      select: { id: true, name: true, phone: true, email: true, role: true, language: true, isVerified: true, isBlocked: true, walletBalance: true, cityId: true, createdAt: true, lastLoginAt: true },
    });
  }

  async blockUser(id: string, block: boolean, actorId: string, actorRole: UserRole) {
    const updated = await this.prisma.user.update({ where: { id }, data: { isBlocked: block }, select: { id: true, name: true, phone: true, isBlocked: true } });
    await logAudit(this.prisma, { actorId, actorRole, action: block ? 'USER_BLOCKED' : 'USER_UNBLOCKED', targetType: 'User', targetId: id });
    return updated;
  }

  // Only a SUPER_ADMIN may grant a privileged role — these five roles can never be
  // self-provisioned through the public OTP endpoint (see auth.module.ts SELF_SIGNUP_ROLES),
  // so this is the only path to becoming an Admin, Delivery Partner, Corporate User, or CRM Agent.
  async setUserRole(actorId: string, actorRole: UserRole, targetId: string, newRole: UserRole) {
    if (actorRole !== UserRole.SUPER_ADMIN) {
      throw new ForbiddenException('Only a Super Admin can assign roles');
    }
    const target = await this.prisma.user.findUnique({ where: { id: targetId }, select: { id: true, role: true } });
    if (!target) throw new NotFoundException('User not found');

    const updated = await this.prisma.user.update({
      where: { id: targetId },
      data: { role: newRole },
      select: { id: true, name: true, phone: true, role: true },
    });
    await logAudit(this.prisma, {
      actorId, actorRole, action: 'ROLE_CHANGED', targetType: 'User', targetId,
      metadata: { from: target.role, to: newRole },
    });
    return updated;
  }

  async listAuditLogs(opts: { action?: string; limit?: number; offset?: number }) {
    return this.prisma.auditLog.findMany({
      where: opts.action ? { action: opts.action } : {},
      include: { actor: { select: { name: true, phone: true } } },
      orderBy: { createdAt: 'desc' },
      take: opts.limit || 100,
      skip: opts.offset || 0,
    });
  }

  async adjustWallet(id: string, amount: number, notes: string) {
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.user.update({ where: { id }, data: { walletBalance: { increment: amount } }, select: { walletBalance: true } });
      await tx.walletTransaction.create({
        data: { userId: id, type: amount >= 0 ? 'CREDIT' : 'DEBIT', reason: 'WALLET_TOPUP', amount: Math.abs(amount), balanceAfter: updated.walletBalance, notes: `Admin: ${notes}` },
      });
      return updated;
    });
  }

  // ─── Vendors ────────────────────────────────────────────────────────

  async pendingVendorApprovals() {
    return this.prisma.serviceVendor.findMany({
      where: { status: VendorStatus.PENDING_VERIFICATION },
      include: { user: { select: { name: true, phone: true, email: true } }, documents: true },
      orderBy: { createdAt: 'asc' },
    });
  }

  async allVendors(opts: { status?: VendorStatus; q?: string; limit?: number; agencyOwner?: boolean; agencyOwnerId?: string }) {
    return this.prisma.serviceVendor.findMany({
      where: {
        ...(opts.status ? { status: opts.status } : {}),
        ...(opts.q ? { OR: [{ fullName: { contains: opts.q, mode: 'insensitive' } }, { businessName: { contains: opts.q, mode: 'insensitive' } }] } : {}),
        ...(opts.agencyOwner ? { isAgencyOwner: true } : {}),
        ...(opts.agencyOwnerId ? { agencyOwnerId: opts.agencyOwnerId } : {}),
      },
      include: { user: { select: { name: true, phone: true, email: true } }, _count: { select: { members: true } } },
      orderBy: { createdAt: 'desc' },
      take: opts.limit || 100,
    });
  }

  async approveVendor(vendorId: string) {
    return this.prisma.serviceVendor.update({ where: { id: vendorId }, data: { status: VendorStatus.ACTIVE } });
  }

  async rejectVendor(vendorId: string, reason: string) {
    return this.prisma.serviceVendor.update({ where: { id: vendorId }, data: { status: VendorStatus.REJECTED, rejectionReason: reason || null } });
  }

  async suspendVendor(vendorId: string) {
    return this.prisma.serviceVendor.update({ where: { id: vendorId }, data: { status: VendorStatus.SUSPENDED, isOnline: false } });
  }

  // Marks a vendor as in-house Remont staff vs an external partner — used by
  // RoutingService to prioritize in-house staff first for DIRECT_PARTNER services (Task 8).
  async setVendorStaffType(vendorId: string, staffType: 'IN_HOUSE' | 'PARTNER') {
    return this.prisma.serviceVendor.update({ where: { id: vendorId }, data: { staffType } });
  }

  // Full profile view for an already-approved vendor — previously the only detail view in
  // admin was PartnerRegistration's pre-approval record; once a vendor became active there
  // was no way to see their photo/documents/address/earnings/withdrawal history from admin
  // at all. Reuses existing data/services throughout — no new tracking, just a single read.
  async getVendorDetail(vendorId: string) {
    const vendor = await this.prisma.serviceVendor.findUnique({
      where: { id: vendorId },
      include: {
        user: { select: { name: true, phone: true, email: true } },
        documents: true,
        cityUpdateRequests: { orderBy: { createdAt: 'desc' }, take: 10 },
        bankUpdateRequests: { orderBy: { createdAt: 'desc' }, take: 5 },
      },
    });
    if (!vendor) throw new NotFoundException('Vendor not found');
    const [ledger, availableBalance, withdrawals] = await Promise.all([
      this.ledger.ledgerForVendor(vendorId, 20),
      this.ledger.availableBalance(vendorId),
      this.prisma.withdrawalRequest.findMany({ where: { vendorId }, orderBy: { createdAt: 'desc' }, take: 20 }),
    ]);
    return { ...vendor, ledger, availableBalance, withdrawals };
  }

  // Full, downloadable financial history for one partner — getVendorDetail()'s own `ledger`
  // is capped at 20 rows for a fast detail-modal load; this is the uncapped version enriched
  // with each entry's related order so an accounting/finance download can actually reconcile
  // (payment mode, Remont's commission share, and the partner's own earning per job) instead
  // of just listing raw ledger amounts with no business context.
  async vendorLedgerForExport(vendorId: string) {
    const vendor = await this.prisma.serviceVendor.findUnique({
      where: { id: vendorId },
      select: { id: true, fullName: true, user: { select: { phone: true } } },
    });
    if (!vendor) throw new NotFoundException('Vendor not found');

    const entries = await this.ledger.ledgerForVendor(vendorId, 5000);
    const orderIds = Array.from(new Set(entries.map((e) => e.orderId).filter(Boolean))) as string[];
    const orders = orderIds.length
      ? await this.prisma.order.findMany({
          where: { id: { in: orderIds } },
          select: { id: true, orderNumber: true, paymentMethod: true, totalAmount: true, remontCommission: true, vendorPayout: true },
        })
      : [];
    const orderById = new Map(orders.map((o) => [o.id, o]));

    const rows = entries.map((e) => {
      const order = e.orderId ? orderById.get(e.orderId) : undefined;
      const amount = Number(e.amount);
      return {
        transactionId: e.id,
        date: e.createdAt,
        partnerId: vendor.id,
        partnerName: vendor.fullName,
        partnerPhone: vendor.user?.phone || '',
        orderId: e.orderId || '',
        orderNumber: order?.orderNumber || '',
        type: e.type,
        paymentMode: order?.paymentMethod || '',
        description: e.notes || '',
        credit: amount > 0 ? amount : '',
        debit: amount < 0 ? Math.abs(amount) : '',
        balanceAfter: Number(e.balanceAfter),
        remontAmount: order?.remontCommission != null ? Number(order.remontCommission) : '',
        partnerEarning: order?.vendorPayout != null ? Number(order.vendorPayout) : '',
        codCollection: order?.totalAmount != null && e.type === 'COD_COLLECTION' ? Number(order.totalAmount) : '',
        settlementRef: e.withdrawalRequestId || '',
      };
    });
    return { vendor: { id: vendor.id, name: vendor.fullName, phone: vendor.user?.phone || '' }, rows };
  }

  // ─── Vendor documents — verify/reject (nothing existed here before; a partner could
  // upload/reupload a document but no admin surface could ever act on it, so it sat at
  // verified:false forever) ────────────────────────────────────────────────────────────
  async verifyVendorDocument(docId: string) {
    const doc = await this.prisma.vendorDocument.findUnique({ where: { id: docId } });
    if (!doc) throw new NotFoundException('Document not found');
    const updated = await this.prisma.vendorDocument.update({ where: { id: docId }, data: { verified: true } });
    const vendor = await this.prisma.serviceVendor.findUnique({ where: { id: doc.vendorId }, select: { userId: true } });
    if (vendor) this.events.emit('vendor.document.verified', { userId: vendor.userId, docType: doc.type });
    return updated;
  }

  async rejectVendorDocument(docId: string) {
    const doc = await this.prisma.vendorDocument.findUnique({ where: { id: docId } });
    if (!doc) throw new NotFoundException('Document not found');
    const updated = await this.prisma.vendorDocument.update({ where: { id: docId }, data: { verified: false } });
    const vendor = await this.prisma.serviceVendor.findUnique({ where: { id: doc.vendorId }, select: { userId: true } });
    if (vendor) this.events.emit('vendor.document.rejected', { userId: vendor.userId, docType: doc.type });
    return updated;
  }

  // ─── Vendor city/address correction requests ───────────────────────────────────────
  async listCityUpdateRequests(status?: string) {
    return this.prisma.vendorCityUpdateRequest.findMany({
      where: status ? { status } : {},
      include: { vendor: { select: { fullName: true, baseCity: true } } },
      orderBy: { createdAt: 'desc' },
    });
  }

  async approveCityUpdate(id: string, adminId: string) {
    const req = await this.prisma.vendorCityUpdateRequest.findUnique({ where: { id } });
    if (!req) throw new NotFoundException('Request not found');
    if (req.status !== 'PENDING') throw new BadRequestException('This request was already reviewed');
    // Only on approval does the requested city actually reach ServiceVendor.baseCity — a
    // rejected or still-pending request never touches the live profile.
    await this.prisma.$transaction([
      this.prisma.serviceVendor.update({ where: { id: req.vendorId }, data: { baseCity: req.requestedCity } }),
      this.prisma.vendorCityUpdateRequest.update({ where: { id }, data: { status: 'APPROVED', reviewedBy: adminId, reviewedAt: new Date() } }),
    ]);
    await logAudit(this.prisma, { actorId: adminId, actorRole: UserRole.ADMIN, action: 'VENDOR_CITY_UPDATE_APPROVED', targetType: 'VendorCityUpdateRequest', targetId: id, metadata: { city: req.requestedCity } });
    const vendorForNotify = await this.prisma.serviceVendor.findUnique({ where: { id: req.vendorId }, select: { userId: true } });
    if (vendorForNotify) this.events.emit('vendor.cityUpdate.approved', { userId: vendorForNotify.userId, city: req.requestedCity });
    return this.prisma.vendorCityUpdateRequest.findUnique({ where: { id } });
  }

  async rejectCityUpdate(id: string, adminId: string) {
    const req = await this.prisma.vendorCityUpdateRequest.findUnique({ where: { id } });
    if (!req) throw new NotFoundException('Request not found');
    if (req.status !== 'PENDING') throw new BadRequestException('This request was already reviewed');
    const updated = await this.prisma.vendorCityUpdateRequest.update({ where: { id }, data: { status: 'REJECTED', reviewedBy: adminId, reviewedAt: new Date() } });
    await logAudit(this.prisma, { actorId: adminId, actorRole: UserRole.ADMIN, action: 'VENDOR_CITY_UPDATE_REJECTED', targetType: 'VendorCityUpdateRequest', targetId: id });
    const vendorForNotify = await this.prisma.serviceVendor.findUnique({ where: { id: req.vendorId }, select: { userId: true } });
    if (vendorForNotify) this.events.emit('vendor.cityUpdate.rejected', { userId: vendorForNotify.userId, city: req.requestedCity });
    return updated;
  }

  // ─── Vendor bank-detail change requests ─────────────────────────────────────────────
  // The partner app files these (POST vendors/service/me/bank-update-request) but nothing
  // could review them — same approve/reject shape as the city requests above. Only an
  // approval writes the details onto ServiceVendor; pending/rejected never touch it.
  async approveBankUpdate(id: string, adminId: string) {
    const req = await this.prisma.vendorBankUpdateRequest.findUnique({ where: { id } });
    if (!req) throw new NotFoundException('Request not found');
    if (req.status !== 'PENDING') throw new BadRequestException('This request was already reviewed');
    await this.prisma.$transaction([
      this.prisma.serviceVendor.update({
        where: { id: req.vendorId },
        data: { bankAccountHolder: req.accountName, bankAccountNumber: req.accountNumber, bankIfsc: req.ifsc },
      }),
      this.prisma.vendorBankUpdateRequest.update({ where: { id }, data: { status: 'APPROVED', reviewedBy: adminId, reviewedAt: new Date() } }),
    ]);
    await logAudit(this.prisma, { actorId: adminId, actorRole: UserRole.ADMIN, action: 'VENDOR_BANK_UPDATE_APPROVED', targetType: 'VendorBankUpdateRequest', targetId: id, metadata: { ifsc: req.ifsc } });
    return this.prisma.vendorBankUpdateRequest.findUnique({ where: { id } });
  }

  async rejectBankUpdate(id: string, adminId: string) {
    const req = await this.prisma.vendorBankUpdateRequest.findUnique({ where: { id } });
    if (!req) throw new NotFoundException('Request not found');
    if (req.status !== 'PENDING') throw new BadRequestException('This request was already reviewed');
    const updated = await this.prisma.vendorBankUpdateRequest.update({ where: { id }, data: { status: 'REJECTED', reviewedBy: adminId, reviewedAt: new Date() } });
    await logAudit(this.prisma, { actorId: adminId, actorRole: UserRole.ADMIN, action: 'VENDOR_BANK_UPDATE_REJECTED', targetType: 'VendorBankUpdateRequest', targetId: id });
    return updated;
  }

  // ─── Vendor Wallet: Base Hold + admin hold/release ─────────────────────
  // Base Hold is a pure withdrawal-floor threshold (see PartnerLedgerService.availableBalance)
  // — no ledger entry, just the stored field an admin can adjust per vendor.
  async setVendorBaseHold(vendorId: string, amount: number) {
    if (!Number.isFinite(amount) || amount < 0) throw new BadRequestException('Enter a valid, non-negative Base Hold amount');
    return this.prisma.serviceVendor.update({ where: { id: vendorId }, data: { baseHoldAmount: amount } });
  }

  async createAdminHold(vendorId: string, amount: number, adminId: string, notes?: string) {
    if (!Number.isFinite(amount) || amount <= 0) throw new BadRequestException('Enter a valid hold amount');
    const vendor = await this.prisma.serviceVendor.findUnique({ where: { id: vendorId } });
    if (!vendor) throw new NotFoundException('Vendor not found');
    return this.prisma.$transaction((tx) => this.ledger.postHold(tx, vendorId, 'ADMIN_MANUAL', amount, { createdBy: adminId, notes }));
  }

  async releaseHold(holdId: string, adminId: string) {
    return this.prisma.$transaction((tx) => this.ledger.releaseHold(tx, holdId, adminId));
  }

  async forfeitHold(holdId: string, reason?: string) {
    return this.prisma.$transaction((tx) => this.ledger.forfeitHold(tx, holdId, reason));
  }

  async extendHold(holdId: string, releaseDueAt: string) {
    const date = new Date(releaseDueAt);
    if (isNaN(date.getTime())) throw new BadRequestException('Invalid release date');
    return this.prisma.partnerHold.update({ where: { id: holdId }, data: { releaseDueAt: date } });
  }

  // Closes a real gap: LedgerEntryType.ADJUSTMENT has existed in the schema since Phase 2 but
  // had no write path anywhere — a manual correction (a support goodwill credit, correcting a
  // data-entry mistake, clawing back an accidental overpayment) had no way to be recorded at
  // all. Mirrors createAdminHold's exact pattern: validate, post through the ledger inside one
  // transaction, keep pendingPayout in sync (increment works for both a positive credit and a
  // negative debit — Prisma's increment with a negative delta is a decrement).
  async postLedgerAdjustment(vendorId: string, amount: number, reason: string, adminId: string) {
    if (!Number.isFinite(amount) || amount === 0) throw new BadRequestException('Enter a non-zero adjustment amount (positive to credit, negative to debit)');
    if (!reason?.trim()) throw new BadRequestException('A reason is required for a manual ledger adjustment');
    const vendor = await this.prisma.serviceVendor.findUnique({ where: { id: vendorId } });
    if (!vendor) throw new NotFoundException('Vendor not found');
    const entry = await this.prisma.$transaction(async (tx) => {
      const posted = await this.ledger.postEntry(tx, vendorId, 'ADJUSTMENT', amount, { createdBy: adminId, notes: reason });
      await tx.serviceVendor.update({ where: { id: vendorId }, data: { pendingPayout: { increment: amount } } });
      return posted;
    });
    await logAudit(this.prisma, { actorId: adminId, actorRole: UserRole.ADMIN, action: 'VENDOR_LEDGER_ADJUSTMENT', targetType: 'ServiceVendor', targetId: vendorId, metadata: { amount, reason } });
    return entry;
  }

  async vendorHolds(vendorId: string) {
    return this.prisma.partnerHold.findMany({ where: { vendorId }, orderBy: { createdAt: 'desc' }, take: 200 });
  }

  // ─── Phase 2: Agency Partner Management ────────────────────────────
  // Same shape as approveVendor/suspendVendor above — an agency owner is just a
  // ServiceVendor with isAgencyOwner:true, so these are targeted additions next
  // to the vendor-lifecycle methods that already do this exact kind of work.

  async approveAgency(vendorId: string, adminId: string) {
    const vendor = await this.prisma.serviceVendor.findUnique({ where: { id: vendorId } });
    if (!vendor) throw new NotFoundException('Partner not found');
    if (!vendor.isAgencyOwner) throw new BadRequestException('This partner is not registered as an agency');
    const updated = await this.prisma.serviceVendor.update({ where: { id: vendorId }, data: { agencyStatus: 'ACTIVE', status: VendorStatus.ACTIVE } });
    await logAudit(this.prisma, { actorId: adminId, actorRole: UserRole.ADMIN, action: 'AGENCY_APPROVED', targetType: 'ServiceVendor', targetId: vendorId });
    this.events.emit('agency.approved', { userId: vendor.userId, vendorId });
    return updated;
  }

  // Members keep working independently while their agency is suspended — the spec
  // states members "work exactly like Individual Service Partners after approval,"
  // so suspending the agency shouldn't silently pull already-approved workers offline.
  async suspendAgency(vendorId: string, adminId: string) {
    const vendor = await this.prisma.serviceVendor.findUnique({ where: { id: vendorId } });
    if (!vendor) throw new NotFoundException('Partner not found');
    if (!vendor.isAgencyOwner) throw new BadRequestException('This partner is not registered as an agency');
    const updated = await this.prisma.serviceVendor.update({ where: { id: vendorId }, data: { agencyStatus: 'SUSPENDED' } });
    await logAudit(this.prisma, { actorId: adminId, actorRole: UserRole.ADMIN, action: 'AGENCY_SUSPENDED', targetType: 'ServiceVendor', targetId: vendorId });
    this.events.emit('agency.suspended', { userId: vendor.userId, vendorId });
    return updated;
  }

  async freezeMember(vendorId: string, adminId: string) {
    const vendor = await this.prisma.serviceVendor.findUnique({ where: { id: vendorId } });
    if (!vendor) throw new NotFoundException('Partner not found');
    if (!vendor.agencyOwnerId) throw new BadRequestException('This partner is not an agency team member');
    const updated = await this.prisma.serviceVendor.update({ where: { id: vendorId }, data: { memberStatus: 'FROZEN', isOnline: false } });
    await logAudit(this.prisma, { actorId: adminId, actorRole: UserRole.ADMIN, action: 'MEMBER_FROZEN', targetType: 'ServiceVendor', targetId: vendorId });
    this.events.emit('member.frozen', { userId: vendor.userId, vendorId });
    return updated;
  }

  async unfreezeMember(vendorId: string, adminId: string) {
    const vendor = await this.prisma.serviceVendor.findUnique({ where: { id: vendorId } });
    if (!vendor) throw new NotFoundException('Partner not found');
    if (!vendor.agencyOwnerId) throw new BadRequestException('This partner is not an agency team member');
    const updated = await this.prisma.serviceVendor.update({ where: { id: vendorId }, data: { memberStatus: 'ACTIVE' } });
    await logAudit(this.prisma, { actorId: adminId, actorRole: UserRole.ADMIN, action: 'MEMBER_UNFROZEN', targetType: 'ServiceVendor', targetId: vendorId });
    this.events.emit('member.unfrozen', { userId: vendor.userId, vendorId });
    return updated;
  }

  async transferMember(vendorId: string, newAgencyOwnerId: string, adminId: string) {
    const [member, newOwner] = await Promise.all([
      this.prisma.serviceVendor.findUnique({ where: { id: vendorId } }),
      this.prisma.serviceVendor.findUnique({ where: { id: newAgencyOwnerId } }),
    ]);
    if (!member) throw new NotFoundException('Partner not found');
    if (!member.agencyOwnerId) throw new BadRequestException('This partner is not an agency team member');
    if (!newOwner || !newOwner.isAgencyOwner) throw new BadRequestException('Target is not an active agency owner');
    const updated = await this.prisma.serviceVendor.update({ where: { id: vendorId }, data: { agencyOwnerId: newAgencyOwnerId } });
    await logAudit(this.prisma, { actorId: adminId, actorRole: UserRole.ADMIN, action: 'MEMBER_TRANSFERRED', targetType: 'ServiceVendor', targetId: vendorId, metadata: { fromAgencyOwnerId: member.agencyOwnerId, toAgencyOwnerId: newAgencyOwnerId } });
    this.events.emit('member.transferred', { userId: member.userId, vendorId });
    return updated;
  }

  // Admin-wide view of Stage F's per-day attendance — the agency-owner-scoped
  // equivalent lives on AgencyController (vendors.module.ts) since that one is
  // self-service; this is the "or all (for admin)" half of the same spec line.
  async vendorAttendance(dateStr?: string, agencyOwnerId?: string) {
    const date = dateStr ? new Date(dateStr) : new Date();
    if (isNaN(date.getTime())) throw new BadRequestException('Invalid date');
    date.setHours(0, 0, 0, 0);
    const where: any = { date };
    if (agencyOwnerId) where.vendor = { OR: [{ id: agencyOwnerId }, { agencyOwnerId }] };
    return this.prisma.vendorAttendance.findMany({
      where,
      include: { vendor: { select: { fullName: true, isAgencyOwner: true, agencyOwnerId: true } } },
      orderBy: { checkInAt: 'desc' },
    });
  }

  async approveWithdrawal(id: string, adminId: string, note?: string) {
    const req = await this.prisma.withdrawalRequest.findUnique({ where: { id } });
    if (!req) throw new NotFoundException('Withdrawal request not found');

    // Idempotency/concurrency fix: two concurrent "Approve" clicks (or a client retry after a
    // timeout) on the same withdrawal request used to both pass this status check via a plain
    // findUnique before either write landed, so both could go on to call record() and pay the
    // vendor twice for the same request. This atomic claim — only the caller whose updateMany
    // actually flips status away from PENDING may proceed — makes WithdrawalRequest.id itself
    // the idempotent reference for "was this specific request already paid", same idiom as
    // ProductHoldSweepService.releaseHold()'s claim.
    const claimed = await this.prisma.withdrawalRequest.updateMany({
      where: { id, status: 'PENDING' },
      data: { status: 'PAID', reviewedBy: adminId, reviewNote: note || null, reviewedAt: new Date() },
    });
    if (claimed.count !== 1) throw new BadRequestException('This request was already reviewed');

    let settlement;
    try {
      // Hands off to the existing, unchanged settlement-recording flow instead of
      // re-implementing "pay a vendor" — record() already atomically decrements pendingPayout
      // AND posts the matching WITHDRAWAL ledger entry (tagged with this withdrawalRequestId).
      settlement = await this.settlements.record(req.vendorId, Number(req.amount), SettlementMode.BANK_TRANSFER, adminId, undefined, note, id);
    } catch (e) {
      // Roll back the claim so a transient failure (e.g. an insufficient-balance race that
      // slipped through, or a DB hiccup) leaves the request retryable instead of permanently
      // stuck "PAID" with no money actually recorded.
      await this.prisma.withdrawalRequest.update({ where: { id }, data: { status: 'PENDING', reviewedBy: null, reviewNote: null, reviewedAt: null } }).catch(() => {});
      throw e;
    }
    await this.prisma.withdrawalRequest.update({ where: { id }, data: { settlementId: settlement.id } });
    await logAudit(this.prisma, { actorId: adminId, actorRole: UserRole.ADMIN, action: 'WITHDRAWAL_APPROVED', targetType: 'WithdrawalRequest', targetId: id, metadata: { amount: req.amount } });
    const vendorForNotify = await this.prisma.serviceVendor.findUnique({ where: { id: req.vendorId }, select: { userId: true } });
    if (vendorForNotify) this.events.emit('withdrawal.approved', { userId: vendorForNotify.userId, amount: Number(req.amount), withdrawalId: id });
    return this.prisma.withdrawalRequest.findUnique({ where: { id } });
  }

  async rejectWithdrawal(id: string, adminId: string, note?: string) {
    const req = await this.prisma.withdrawalRequest.findUnique({ where: { id } });
    if (!req) throw new NotFoundException('Withdrawal request not found');
    if (req.status !== 'PENDING') throw new BadRequestException('This request was already reviewed');
    const updated = await this.prisma.withdrawalRequest.update({ where: { id }, data: { status: 'REJECTED', reviewedBy: adminId, reviewNote: note || null, reviewedAt: new Date() } });
    await logAudit(this.prisma, { actorId: adminId, actorRole: UserRole.ADMIN, action: 'WITHDRAWAL_REJECTED', targetType: 'WithdrawalRequest', targetId: id });
    const vendorForNotify = await this.prisma.serviceVendor.findUnique({ where: { id: req.vendorId }, select: { userId: true } });
    if (vendorForNotify) this.events.emit('withdrawal.rejected', { userId: vendorForNotify.userId, amount: Number(req.amount), withdrawalId: id, note });
    return updated;
  }

  // Permanent removal — SUPER_ADMIN only at the route level. Regular admins use
  // suspendVendor() + createDeleteRequest() instead; see the Delete Request workflow below.
  async deleteServiceVendorDirect(vendorId: string) {
    const vendor = await this.prisma.serviceVendor.findUnique({ where: { id: vendorId } });
    if (!vendor) throw new NotFoundException('Partner not found');
    return this.prisma.serviceVendor.delete({ where: { id: vendorId } });
  }

  // ─── Product Vendors (Sellers) ────────────────────────────────────────
  // Admin-managed only for this phase — no public self-registration.
  // See docs/archive/PROJECT_ROADMAP.md "Phase 1" for the hybrid seller model this implements.

  async listProductVendors(opts: { status?: VendorStatus; q?: string; limit?: number }) {
    return this.prisma.productVendor.findMany({
      where: {
        ...(opts.status ? { status: opts.status } : {}),
        ...(opts.q ? { businessName: { contains: opts.q, mode: 'insensitive' } } : {}),
      },
      include: {
        user: { select: { name: true, phone: true, email: true, isBlocked: true } },
        _count: { select: { products: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: opts.limit || 100,
    });
  }

  async createProductVendor(data: CreateProductVendorDto) {
    const existingUser = await this.prisma.user.findUnique({ where: { phone: data.phone } });
    if (existingUser && existingUser.role !== UserRole.CUSTOMER && existingUser.role !== UserRole.PRODUCT_VENDOR) {
      throw new BadRequestException(`This phone number is already registered as ${existingUser.role}`);
    }
    if (existingUser?.role === UserRole.PRODUCT_VENDOR) {
      const already = await this.prisma.productVendor.findUnique({ where: { userId: existingUser.id } });
      if (already) throw new BadRequestException('A seller account already exists for this phone number');
    }

    // Admin-provisioned, same as AdminService.setUserRole(): upsert the User directly with
    // the target role, isVerified:true. The seller then logs in through the normal
    // /auth/send-otp + /auth/verify-otp flow — no separate password system needed for sellers.
    const user = await this.prisma.user.upsert({
      where: { phone: data.phone },
      update: { role: UserRole.PRODUCT_VENDOR, isVerified: true, name: data.name },
      create: { phone: data.phone, name: data.name, role: UserRole.PRODUCT_VENDOR, isVerified: true },
    });

    return this.prisma.productVendor.create({
      data: {
        userId: user.id,
        businessName: data.businessName,
        gstNumber: data.gstNumber || null,
        city: data.city || null,
        address: data.address || null,
        pickupAddress: data.pickupAddress || null,
        status: VendorStatus.ACTIVE,
      },
      include: { user: { select: { name: true, phone: true } } },
    });
  }

  async updateProductVendor(id: string, data: UpdateProductVendorDto) {
    return this.prisma.productVendor.update({
      where: { id },
      data,
      include: { user: { select: { name: true, phone: true } } },
    });
  }

  async suspendProductVendor(id: string) {
    return this.prisma.productVendor.update({ where: { id }, data: { status: VendorStatus.SUSPENDED } });
  }

  // Permanent removal — SUPER_ADMIN only at the route level. Regular admins use
  // suspendProductVendor() + createDeleteRequest() instead.
  async deleteProductVendorDirect(id: string) {
    const seller = await this.prisma.productVendor.findUnique({ where: { id } });
    if (!seller) throw new NotFoundException('Seller not found');
    return this.prisma.productVendor.delete({ where: { id } });
  }

  async activateProductVendor(id: string) {
    return this.prisma.productVendor.update({ where: { id }, data: { status: VendorStatus.ACTIVE } });
  }

  // ─── Orders ─────────────────────────────────────────────────────────

  async orderStats() {
    const [total, newOrders, active, completed, cancelled, revenue, stuck] = await Promise.all([
      this.prisma.order.count(),
      this.prisma.order.count({ where: { status: 'CONFIRMED' } }), // unpaid online attempts are not new orders
      this.prisma.order.count({ where: { status: { in: ['VENDOR_ASSIGNED', 'VENDOR_EN_ROUTE', 'STARTED', 'IN_PROGRESS', 'EXTRA_WORK_ADDED'] } } }),
      this.prisma.order.count({ where: { status: 'COMPLETED' } }),
      this.prisma.order.count({ where: { status: 'CANCELLED' } }),
      this.prisma.order.aggregate({ _sum: { totalAmount: true }, where: { paymentStatus: 'PAID' } }),
      // Confirmed, unassigned, at least one dispatch wave already went out with no
      // takers — the count backing the admin "stuck orders" queue badge.
      this.prisma.order.count({ where: { status: 'CONFIRMED', vendorId: null, dispatchAttempts: { gte: 1 } } }),
    ]);
    return { total, new: newOrders, active, completed, cancelled, revenue: Number(revenue._sum.totalAmount || 0), stuck };
  }

  async listOrders(opts: { status?: string; city?: string; q?: string; channel?: string; limit?: number; offset?: number; stuck?: boolean; invoiceFailed?: boolean }) {
    const where: any = {
      // "Stuck" = confirmed, unassigned, and at least one auto-dispatch wave already
      // went out with nobody accepting — the admin queue this powers is exactly the
      // "orders vendors keep declining/ignoring" list, so an admin can call someone
      // directly and force-assign via listActiveVendors()/forceAssignVendor().
      ...(opts.stuck ? { status: OrderStatus.CONFIRMED, vendorId: null, dispatchAttempts: { gte: 1 } } : {}),
      // Completed orders whose auto-invoice generation threw and was never retried
      // successfully — see invoiceGenerationFailed on Order and generateInvoice() above,
      // which is the idempotent retry action for this exact queue.
      ...(opts.invoiceFailed ? { invoiceGenerationFailed: true } : {}),
      ...(opts.status ? { status: opts.status as OrderStatus } : {}),
      ...(opts.channel ? { channel: opts.channel as any } : {}),
      ...(opts.city ? { address: { city: { contains: opts.city, mode: 'insensitive' } } } : {}),
      ...(opts.q ? {
        OR: [
          { orderNumber: { contains: opts.q, mode: 'insensitive' } },
          { guestPhone: { contains: opts.q, mode: 'insensitive' } },
          { guestName: { contains: opts.q, mode: 'insensitive' } },
          { customer: { phone: { contains: opts.q, mode: 'insensitive' } } },
          { customer: { name: { contains: opts.q, mode: 'insensitive' } } },
        ],
      } : {}),
    };
    return this.prisma.order.findMany({
      where,
      include: {
        customer: { select: { name: true, phone: true } },
        vendor: { select: { id: true, fullName: true, staffType: true, user: { select: { name: true, phone: true } } } },
        service: { select: { name: true, basePrice: true, durationMinutes: true, fulfillmentType: true } },
        serviceItems: { include: { service: { select: { name: true, basePrice: true } } } },
        address: { select: { city: true, fullAddress: true } },
        invoice: { select: { id: true, invoiceNumber: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: opts.limit ? Number(opts.limit) : 100,
      skip: opts.offset ? Number(opts.offset) : 0,
    });
  }

  async adminGetOrder(orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        customer: { select: { id: true, name: true, phone: true, email: true, walletBalance: true } },
        vendor: { include: { user: { select: { name: true, phone: true } } } },
        service: { include: { category: { select: { name: true } } } },
        serviceItems: { include: { service: { include: { category: { select: { name: true } } } } } },
        address: true,
        items: { include: { product: { select: { name: true, sku: true, images: true } } } },
        extraWorkItems: { select: EXTRA_WORK_ITEM_PUBLIC_SELECT },
        invoice: true,
      },
    });
    if (!order) throw new NotFoundException('Order not found');

    // Billing classification + explicit partner-vs-Remont revenue split, shown as two
    // visually distinct blocks in the admin order detail screen — the partner's amount
    // must never be presented as Remont's own revenue (see billing-engine.ts). Reads the
    // frozen value off the invoice once one exists; otherwise resolves live from the
    // order's current type/vendor staffing, which is what will actually get frozen once
    // an invoice is generated.
    const transactionType = order.invoice?.transactionType || resolveBillingTransactionType(order.type, order.vendor?.staffType);
    const partnerAmount = Number(order.serviceAmount) + order.extraWorkItems.reduce((s, e) => s + Number(e.amount), 0);
    const remontRevenue = transactionType === 'DIRECT_PROJECT'
      ? Number(order.subtotal)
      : Number(order.remontCommission) + Number(order.platformCharges);
    const billing = {
      transactionType,
      partnerAmount: transactionType === 'PLATFORM_SERVICE' ? partnerAmount : 0,
      remontRevenue,
      note: transactionType === 'PLATFORM_SERVICE'
        ? 'Partner amount is settled to the partner and is not Remont revenue — only the platform fee is.'
        : transactionType === 'MARKETPLACE_PRODUCT'
          ? 'Product sale value belongs to the seller — only Remont\'s marketplace commission (if any) is Remont revenue.'
          : 'Remont fulfils this order directly — the full value is Remont revenue.',
    };
    // Every in-person collection on this job, so admins can see and confirm partner-reported cash.
    const cashCollections = await this.prisma.paymentTransaction.findMany({
      where: { orderId, gateway: 'CASH_COLLECTION' },
      select: { id: true, amount: true, status: true, collectionMode: true, collectedBy: true, collectedLocation: true, createdAt: true, verifiedAt: true, verifiedBy: true, verificationMethod: true },
      orderBy: { createdAt: 'asc' },
    });
    return { ...order, billing, cashCollections };
  }

  async adminCreateOrder(data: {
    serviceId: string; cityId: string; slotDate: string; slotTime: string;
    guestName: string; guestPhone: string; guestEmail?: string;
    fullAddress: string; notes?: string; channel?: string; leadId?: string;
  }) {
    const svc = await this.prisma.service.findUnique({ where: { id: data.serviceId }, include: { category: { select: { serviceModel: true, gstSection95Status: true, partnerGstProfile: true } } } });
    if (!svc) throw new NotFoundException('Service not found');
    const city = await this.prisma.city.findUnique({ where: { id: data.cityId } });
    if (!city) throw new NotFoundException('City not found');

    let user = await this.prisma.user.findUnique({ where: { phone: data.guestPhone } });
    if (!user) {
      user = await this.prisma.user.create({
        data: { phone: data.guestPhone, name: data.guestName, role: 'CUSTOMER', isVerified: false },
      });
    }

    const cityPrice = await this.cities.getServicePrice(city.name, data.serviceId);
    const priced = await priceServiceBooking(this.prisma, svc, city.id, cityPrice !== null ? cityPrice : Number(svc.basePrice));
    const serviceAmount = priced.serviceAmount;
    const commissionResult = priced.commissionResult;
    const pricing = await priceServiceBookingSnapshot(this.prisma, { lines: [{ service: svc as any, amount: serviceAmount }], category: (svc as any).category, cityId: city.id });
    const gstAmount = pricing ? pricing.result.gstAmount : Math.round(serviceAmount * (priced.gstRatePercent / 100) * 100) / 100;

    const [h, m] = data.slotTime.split(':').map(Number);
    const slotStart = new Date(data.slotDate); slotStart.setHours(h, m || 0, 0, 0);
    const slotEnd = new Date(slotStart.getTime() + svc.durationMinutes * 60000);

    const address = await this.prisma.address.create({
      data: { userId: user.id, label: 'Booking', fullAddress: data.fullAddress, city: city.name, state: city.state, pincode: '000000', latitude: city.latitude, longitude: city.longitude, isDefault: false },
    });

    const count = await this.prisma.order.count();
    const orderNumber = (await import('../../common')).generateOrderNumber('REM', count);
    const order = await this.prisma.order.create({
      data: {
        orderNumber, customerId: user.id, serviceId: data.serviceId, addressId: address.id,
        type: 'SERVICE', channel: (data.channel as any) || 'CRM_AGENT',
        status: 'CONFIRMED', paymentStatus: 'PENDING',
        guestName: data.guestName, guestPhone: data.guestPhone, guestEmail: data.guestEmail || null,
        adminNotes: data.notes || null, slotStart, slotEnd,
        startOtp: Math.floor(1000 + Math.random() * 9000).toString(),
        serviceAmount, productsAmount: 0, subtotal: serviceAmount,
        couponDiscount: 0, membershipDiscount: 0, walletUsed: 0,
        gstAmount, totalAmount: serviceAmount + gstAmount,
        remontCommission: commissionResult.commissionAmount,
        ...(pricing ? orderFieldsFromSnapshot(pricing) : {}),
        minimumChargeAdjustment: priced.minimumChargeAdjustment, minimumChargeRuleId: priced.minimumChargeRuleId || undefined,
        vendorPayout: serviceAmount - commissionResult.commissionAmount,
        commissionRuleId: commissionResult.ruleId,
        commissionRuleLabel: commissionResult.ruleLabel,
        leadId: data.leadId || undefined,
      },
      include: { service: true, address: true, customer: { select: { name: true, phone: true } } },
    });
    // Convert-to-Order (admin Leads console) — link back and flip the lead's funnel
    // status, closing the gap where Lead.convertedAt/convertedOrderId were permanently
    // unused columns (nothing ever called CrmService.markConverted() before this).
    if (data.leadId) await this.crm.markConverted(data.leadId, order.id);
    return order;
  }

  async forceAssignVendor(orderId: string, vendorId: string, actorId?: string, actorRole?: UserRole) {
    // Every automated routing/dispatch path (RoutingService, DispatchService,
    // availableJobs/acceptJob) already refuses to touch a product-only order — this was
    // the one unguarded path: an admin opening the "Assign Vendor" (Service Partner)
    // panel on a pure-product order could force-assign it, even firing the same
    // job.offer.created notification a real service job would. A Service Partner is
    // never the right recipient for a product order — that belongs to the Product's
    // own ProductVendor/Seller (see ProductVendorsService.myOrders()).
    const existing = await this.prisma.order.findUnique({ where: { id: orderId }, select: { serviceId: true, vendorId: true, arrivedAt: true, serviceModel: true, pricingSnapshot: true } });
    if (!existing) throw new NotFoundException();
    // A partner may only be assigned to a confirmed order — never to an unpaid online order.
    const lifecycle = await this.prisma.order.findUnique({ where: { id: orderId }, select: { status: true } });
    if (lifecycle?.status === 'PENDING_PAYMENT') {
      throw new BadRequestException('This order is not confirmed — the online payment was not completed. A partner can be assigned only after payment.');
    }
    if (lifecycle?.status === 'CANCELLED') throw new BadRequestException('This order is cancelled.');
    if (await isReviewOrder(this.prisma, orderId)) {
      throw new BadRequestException('This is a Google Play review demo order. It is never assigned to a partner.');
    }
    if (!existing.serviceId) {
      throw new BadRequestException('This order has no service — a Service Partner cannot be assigned to a product-only order.');
    }
    // A different partner must record their own arrival — the previous partner's is cleared
    // (it stays in the order timeline). Re-assigning the same partner keeps it.
    const clearedArrival = !!existing.arrivedAt && existing.vendorId !== vendorId;
    // The booking was priced for one service model at checkout — only matching staff can take it.
    if (existing.serviceModel) {
      const target = await this.prisma.serviceVendor.findUnique({ where: { id: vendorId }, select: { staffType: true, gstin: true } });
      if (!target) throw new NotFoundException('Partner not found');
      if (!vendorAllowedForOrder(existing, target)) {
        const profile = (existing.pricingSnapshot as any)?.params?.partnerGstProfile;
        throw new BadRequestException(existing.serviceModel === 'IN_HOUSE'
          ? 'This is an in-house service — assign one of Remont\'s own technicians.'
          : target.staffType === 'IN_HOUSE'
            ? 'This is a partner marketplace service — assign an external partner, not an in-house technician.'
            : profile === 'REGISTERED_ONLY'
              ? 'This booking was priced for a GST-registered partner — assign a partner with a valid GSTIN.'
              : 'This booking was priced without partner GST — assign a partner who is not GST-registered.');
      }
    }
    const updated = await this.prisma.order.update({
      where: { id: orderId },
      data: { vendorId, status: OrderStatus.VENDOR_ASSIGNED, ...(clearedArrival ? ARRIVAL_RESET_DATA : {}) },
      include: { vendor: { include: { user: { select: { name: true, phone: true } } } }, service: true, address: true },
    });
    await writeOrderTimeline(this.prisma, { orderId, status: OrderStatus.VENDOR_ASSIGNED, actorId, actorRole, note: clearedArrival ? "Force-assigned by admin — previous partner's arrival record cleared" : 'Force-assigned by admin' });
    // Previously this silently set vendorId with no notification of any kind — the
    // vendor only ever found out by happening to check their job list. Now goes
    // through the same ring/push/WhatsApp-fallback path as auto-routed jobs.
    if (updated.vendor) {
      this.events.emit('job.offer.created', { vendorUserId: updated.vendor.userId, orderId: updated.id, order: updated });
    }
    return updated;
  }

  /**
   * Admin status changes are limited to legitimate operational moves. Completion, payment, refund
   * and start states can only be reached through their real workflows (partner OTP flow, verified
   * payments, Refunds) — an override must never create a completion, an invoice, earnings or a
   * "refunded" state without the money and records behind it. CANCELLED goes through the full
   * cancellation workflow.
   */
  async adminUpdateStatus(orderId: string, status: string, note?: string, actorId?: string, actorRole?: UserRole) {
    const validStatuses = ['PENDING_PAYMENT', 'CONFIRMED', 'VENDOR_ASSIGNED', 'VENDOR_EN_ROUTE', 'STARTED', 'IN_PROGRESS', 'EXTRA_WORK_ADDED', 'COMPLETED', 'INVOICED', 'CLOSED', 'CANCELLED', 'REFUNDED'];
    if (!validStatuses.includes(status)) throw new BadRequestException(`Invalid status: ${status}`);
    const order = await this.prisma.order.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundException('Order not found');
    if (status === 'CANCELLED') return this.adminCancelOrder(orderId, note || 'Cancelled by admin', actorId, actorRole);
    const ALLOWED: Record<string, string[]> = {
      VENDOR_EN_ROUTE: ['VENDOR_ASSIGNED'], // partner on the way, app could not update
      CLOSED: ['COMPLETED', 'INVOICED'],     // final closure of a completed job
    };
    const WHY: Record<string, string> = {
      PENDING_PAYMENT: 'payment state is set only by checkout',
      CONFIRMED: 'an order is confirmed only by a verified payment or a cash-on-service booking',
      VENDOR_ASSIGNED: 'use "Assign partner"',
      STARTED: 'a job starts only with the customer\'s start OTP',
      IN_PROGRESS: 'set by the partner flow',
      EXTRA_WORK_ADDED: 'set by the partner flow',
      COMPLETED: 'a job completes only with the customer\'s completion OTP in the partner flow',
      INVOICED: 'invoices are issued automatically on completion',
      REFUNDED: 'refunds are processed in Admin › Refunds',
    };
    const allowedFrom = ALLOWED[status];
    if (!allowedFrom) throw new BadRequestException(`Can't set ${status} here — ${WHY[status] || 'not an admin action'}`);
    if (!allowedFrom.includes(order.status)) throw new BadRequestException(`Can't move from ${order.status} to ${status}`);
    if (status === 'VENDOR_EN_ROUTE' && !order.vendorId) throw new BadRequestException('No partner is assigned to this order');
    const moved = await this.prisma.order.updateMany({ where: { id: orderId, status: order.status }, data: { status: status as any, ...(note ? { adminNotes: note } : {}) } });
    if (moved.count !== 1) throw new BadRequestException('The order changed meanwhile — reload and try again');
    await writeOrderTimeline(this.prisma, { orderId, status, note, actorId, actorRole });
    if (actorId && actorRole) await logAudit(this.prisma, { actorId, actorRole, action: 'ORDER_STATUS_OVERRIDE', targetType: 'Order', targetId: orderId, metadata: { from: order.status, to: status, note: note || null } });
    return this.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
  }

  private async autoGenerateInvoice(orderId: string) {
    await this.invoices.generateForOrder(orderId);
    await this.prisma.order.update({ where: { id: orderId }, data: { status: 'INVOICED' as any } });
  }

  async adminUpdateNote(orderId: string, note: string) {
    return this.prisma.order.update({ where: { id: orderId }, data: { adminNotes: note } });
  }

  // ─── Phase 5 — product-order shipments / COD settlement / return-inspection ───
  async listShipmentsForAdmin(codSettlementStatus?: string) {
    return this.shipments.listShipments(codSettlementStatus ? { codSettlementStatus: codSettlementStatus as any } : {});
  }
  async codSettle(shipmentId: string, adminId: string) { return this.shipments.codSettle(shipmentId, adminId); }
  async codSettleBatch(shipmentIds: string[], adminId: string) { return this.shipments.codSettleBatch(shipmentIds || [], adminId); }
  async codReconcile(shipmentId: string, adminId: string) { return this.shipments.codReconcile(shipmentId, adminId); }

  async listReturnShipmentsForAdmin(inspectionStatus?: string) {
    return this.prisma.returnShipment.findMany({
      where: inspectionStatus ? { inspectionStatus: inspectionStatus as any } : {},
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: { order: { select: { orderNumber: true, customerId: true } }, supportCase: { select: { caseNumber: true, issueType: true } } },
    });
  }
  // Phase 6 — the ONE place any return/replacement decision is finalized. The seller's own
  // route (ProductVendorsService.recommendReturn()) only ever writes sellerRecommendation now —
  // it can never move inspectionStatus off PENDING — so finalize()'s existing PENDING guard is
  // naturally satisfied on this, the admin's, first and only call. No "reset to PENDING" hack
  // needed anymore (that was only ever necessary because the seller used to be able to finalize
  // directly).
  async adminDecideReturn(returnShipmentId: string, decision: 'ACCEPTED' | 'REJECTED', adminId: string, notes?: string) {
    await this.returns.finalize(returnShipmentId, decision, adminId, UserRole.ADMIN, notes);
    return this.prisma.returnShipment.findUniqueOrThrow({ where: { id: returnShipmentId } });
  }

  async finalizeRtoRefund(returnShipmentId: string, adminId: string, notes?: string) {
    await this.returns.finalizeRto(returnShipmentId, adminId, UserRole.ADMIN, notes);
    return this.prisma.returnShipment.findUniqueOrThrow({ where: { id: returnShipmentId } });
  }

  // ─── Phase 6 — multi-provider reverse logistics ───────────────────────────
  async listLogisticsProviders() {
    const rows = await this.prisma.logisticsProvider.findMany({ orderBy: [{ baseCost: 'asc' }, { priority: 'asc' }] });
    // Credentials never reach the frontend — return a derived boolean instead of the raw JSON,
    // deliberately not replicating getIntegrations()'s unmasked-secret behaviour above.
    return rows.map(({ credentialsJson, ...rest }) => ({ ...rest, hasCredentials: !!credentialsJson }));
  }
  async createLogisticsProvider(data: any) {
    return this.prisma.logisticsProvider.create({ data });
  }
  async updateLogisticsProvider(id: string, data: any) {
    return this.prisma.logisticsProvider.update({ where: { id }, data });
  }
  async toggleLogisticsProvider(id: string, isActive: boolean) {
    return this.prisma.logisticsProvider.update({ where: { id }, data: { isActive } });
  }

  // Same Promise.all idiom as globalStats() above.
  async logisticsStats() {
    const som = new Date(); som.setDate(1); som.setHours(0, 0, 0, 0);
    const [activeProviders, returnCount, rtoCount, warrantyShipmentCount, pendingAdminDecision, pendingWarrantyDecision, codPendingSettlement] = await Promise.all([
      this.prisma.logisticsProvider.count({ where: { isActive: true } }),
      this.prisma.returnShipment.count({ where: { kind: 'RETURN', createdAt: { gte: som } } }),
      this.prisma.returnShipment.count({ where: { kind: 'RTO', createdAt: { gte: som } } }),
      this.prisma.returnShipment.count({ where: { kind: 'WARRANTY', createdAt: { gte: som } } }),
      this.prisma.returnShipment.count({ where: { inspectionStatus: 'PENDING', sellerRecommendation: { not: null } } }),
      this.prisma.warrantyCase.count({ where: { status: 'ADMIN_REVIEW' } }),
      this.prisma.shipment.count({ where: { codSettlementStatus: 'COD_SETTLEMENT_PENDING' } }),
    ]);
    return { activeProviders, returnCount, rtoCount, warrantyShipmentCount, pendingAdminDecision, pendingWarrantyDecision, codPendingSettlement };
  }

  // ─── Phase 6 — warranty claims ─────────────────────────────────────────────
  async listWarrantyCasesForAdmin(status?: string) {
    return this.warranty.listForAdmin(status);
  }
  async adminDecideWarranty(warrantyCaseId: string, decision: 'APPROVED_REPAIR' | 'APPROVED_REPLACEMENT' | 'APPROVED_REFUND' | 'REJECTED', adminId: string, notes?: string) {
    await this.warranty.decide(warrantyCaseId, decision, adminId, notes);
    return this.prisma.warrantyCase.findUniqueOrThrow({ where: { id: warrantyCaseId } });
  }

  // "Live vendors" for the admin to call/assign directly — mirrors DispatchService's
  // isOnline + ACTIVE + not-FROZEN eligibility so what an admin sees to hand-assign is
  // never a superset of who auto-dispatch would actually ring. Passing orderId sorts by
  // distance to that order's address (nearest first, like DispatchService's scoring) so
  // the admin can just call down the list; without it, falls back to rating-desc.
  //
  // Production incident: a Vadodara Plumbing job's manual-assign list showed vendors from
  // every city and every category — this method only ever filtered on status/online/skill
  // (and only IF a `skill` param happened to be passed, which the admin frontend never
  // did), then just SORTED the unfiltered result by distance with no cutoff. Now the
  // order's own category is read directly (never left to an optional query param) and
  // normalized the same way DispatchService.dispatch() normalizes it, and every candidate
  // is run through the SAME isVendorLocationEligible() rule dispatch/isEligibleForOrder use
  // — so this list is never a superset of who the system would actually offer the job to.
  async listActiveVendors(skill?: string, orderId?: string) {
    const normalizedSkillParam = skill ? normalizeSkillKey(skill) : undefined;

    if (!orderId) {
      return this.prisma.serviceVendor.findMany({
        where: {
          status: 'ACTIVE',
          isOnline: true,
          ...NOT_FROZEN_MEMBER_FILTER, // excludes a frozen agency member; null (non-agency) vendors stay eligible
          ...(normalizedSkillParam ? { skills: { has: normalizedSkillParam } } : {}),
        },
        include: { user: { select: { name: true, phone: true } } },
        orderBy: { rating: 'desc' },
        take: 100,
      });
    }

    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { address: true, service: { include: { category: { select: { key: true } } } } },
    });
    // A product-only order has no Service Partner to assign at all — same rule
    // forceAssignVendor() enforces, applied here too so the admin UI never even offers a
    // vendor list for one.
    if (!order?.serviceId) return [];

    // The order's own category is the authoritative required skill — an explicit `skill`
    // param is only a fallback for the rare case the category can't be resolved, never
    // allowed to override/broaden what this specific job actually needs.
    const requiredSkill = order.service?.category?.key
      ? normalizeSkillKey(order.service.category.key)
      : normalizedSkillParam;

    // Scale fix: same gap DispatchService.dispatch() had — this previously fetched up to
    // 100 skill-matching online vendors NATIONWIDE with no geographic filter at all, then
    // filtered/sorted in-app. Once the nationwide pool for a given skill exceeds 100, the
    // real eligible nearby vendor for this order could simply never be among the rows
    // fetched. Prefilter at the DB level the same way dispatch does: a generous lat/lng
    // bounding box when the order has real GPS, else the vendor's own city, before the
    // in-app isVendorLocationEligible() exact check runs on a now-bounded candidate set.
    const lat = order.address?.latitude, lng = order.address?.longitude;
    const hasOrderCoords = isValidIndiaCoords(lat, lng);
    const geoWhere = hasOrderCoords
      ? (() => {
          const box = boundingBoxForRadius(lat!, lng!, MAX_DISPATCH_RADIUS_KM);
          return { currentLatitude: { gte: box.minLat, lte: box.maxLat }, currentLongitude: { gte: box.minLng, lte: box.maxLng } };
        })()
      : order.address?.city
        ? { baseCity: { equals: order.address.city, mode: 'insensitive' as const } }
        : {};

    const vendors = await this.prisma.serviceVendor.findMany({
      where: {
        status: 'ACTIVE',
        isOnline: true,
        ...NOT_FROZEN_MEMBER_FILTER,
        ...(requiredSkill ? { skills: { has: requiredSkill } } : {}),
        ...geoWhere,
      },
      include: { user: { select: { name: true, phone: true } } },
      take: 200,
    });

    const eligible = vendors.filter((v) => isVendorLocationEligible(v, order));

    if (!hasOrderCoords) return eligible.sort((a, b) => b.rating - a.rating);

    return eligible
      .map((v) => ({
        ...v,
        distanceKm: v.currentLatitude != null && v.currentLongitude != null
          ? Math.round(haversineKm(lat!, lng!, v.currentLatitude, v.currentLongitude) * 10) / 10
          : null,
      }))
      .sort((a, b) => (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity));
  }

  async adminCancelOrder(orderId: string, reason: string, actorId?: string, actorRole?: UserRole) {
    const order = await this.prisma.order.findUnique({ where: { id: orderId }, include: { shipment: true, items: { take: 1 } } });
    // Phase 6 — same product-aware/shipment-stage branch as OrdersService.cancel() (see that
    // method's doc comment for the full reasoning). SERVICE-order behaviour below is
    // byte-for-byte unchanged.
    const isProduct = order?.type === 'PRODUCT' || (order?.items?.length ?? 0) > 0;
    if (isProduct) {
      if (order && ['COMPLETED', 'CANCELLED', 'REFUNDED'].includes(order.status)) {
        throw new BadRequestException('This order can no longer be cancelled — please raise a return request instead');
      }
      if (order?.shipment && ['PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY'].includes(order.shipment.status)) {
        await this.returns.initiateRto({ id: order.id, orderNumber: order.orderNumber }, order.shipment.id, actorId || 'ADMIN', reason);
        return this.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
      }
      if (order?.shipment?.status === 'DELIVERED') {
        throw new BadRequestException('This order has already been delivered — please raise a return request instead');
      }
      // else: not yet shipped — falls through to the plain-cancel transaction below, unchanged
    }
    // Same Lead Cost refund guard as OrdersService.cancel() (orders.module.ts) — "admin
    // approves" from the spec maps to this admin-initiated cancel path. The updateMany()
    // compare-and-swap on leadCostRefunded (rather than a plain read-then-write) is what
    // actually prevents a double-refund if this races the customer cancel path for the same
    // order — see the race-condition fix comment on OrdersService.cancel().
    if (!order) throw new NotFoundException('Order not found');
    if (!isProduct && ['COMPLETED', 'INVOICED', 'CLOSED', 'CANCELLED', 'REFUNDED'].includes(order.status)) {
      throw new BadRequestException('A completed, invoiced or closed job cannot be cancelled — use Admin › Refunds for money back');
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      const cancelled = await tx.order.update({ where: { id: orderId }, data: { status: OrderStatus.CANCELLED, cancelledAt: new Date(), cancelReason: `Admin: ${reason}`, adminNotes: reason } });
      // Wallet taken for a never-paid order goes straight back; money actually received becomes a
      // refund request for review (this cancellation itself moves no money).
      const walletReturned = await releaseUnpaidOrderWallet(tx, order, `Order ${order.orderNumber} cancelled by Remont before payment`);
      // Reserved product units go back to inventory (once).
      await releaseProductStock(tx, order);
      const received = order.paymentStatus === 'PAID' || order.paymentStatus === 'PARTIAL' || Number(order.cartPaidAmount || 0) > 0
        || (!walletReturned && Number(order.walletUsed || 0) > 0);
      if (received) {
        const open = await tx.refundRequest.findFirst({ where: { orderId, status: { in: ['REQUESTED', 'PARTNER_RESPONDED', 'UNDER_REVIEW', 'ESCALATED'] } }, select: { id: true } });
        if (!open) {
          await tx.refundRequest.create({ data: { orderId, customerId: order.customerId, reason: `Order cancelled by Remont: ${reason}`, evidenceUrls: [], partnerId: order.vendorId || undefined, status: 'REQUESTED' } });
        }
      }
      if (order?.vendorId && Number(order.leadCostAmount) > 0) {
        const claimed = await tx.order.updateMany({
          where: { id: orderId, leadCostRefunded: false },
          data: { leadCostRefunded: true },
        });
        if (claimed.count === 1) {
          await this.ledger.refundLeadCost(tx, order.vendorId, orderId, Number(order.leadCostAmount));
          await tx.serviceVendor.update({ where: { id: order.vendorId }, data: { pendingPayout: { increment: Number(order.leadCostAmount) } } });
        }
      }
      return cancelled;
    });
    await writeOrderTimeline(this.prisma, { orderId, status: OrderStatus.CANCELLED, note: reason, actorId, actorRole });
    return updated;
  }

  async refundOrder(orderId: string, reason: string, actorId?: string, actorRole?: UserRole) {
    // Marking an order "refunded" without moving money or issuing a credit note made the books
    // wrong. Refunds go through Admin › Refunds (money, credit note, partner recovery, audit).
    void orderId; void reason; void actorId; void actorRole;
    throw new BadRequestException('Refunds are processed in Admin › Refunds, which returns the money and issues the credit note');
  }

  // ─── Cities ─────────────────────────────────────────────────────────

  async createCity(data: { name: string; state: string; latitude: number; longitude: number; pincodes?: string[]; isActive?: boolean; activeServiceKeys?: string[] }) {
    return this.prisma.city.create({ data: { ...data, pincodes: data.pincodes || [], activeServiceKeys: data.activeServiceKeys || [] } });
  }

  async updateCity(name: string, data: { state?: string; latitude?: number; longitude?: number; pincodes?: string[]; isActive?: boolean; activeServiceKeys?: string[]; priceMultiplier?: number }) {
    return this.prisma.city.update({ where: { name }, data });
  }

  async toggleCityActive(cityName: string, isActive: boolean) {
    return this.prisma.city.update({ where: { name: cityName }, data: { isActive } });
  }

  async listCities() {
    return this.prisma.city.findMany({ orderBy: { name: 'asc' } });
  }

  // Bulk activation — the single-city toggleCityActive() above still works for one-off
  // changes; these cover "activate multiple", "activate all", "deactivate all" from the
  // admin city-management UI without needing a code change or redeploy per city.
  async bulkToggleCities(cityNames: string[], isActive: boolean) {
    return this.prisma.city.updateMany({ where: { name: { in: cityNames } }, data: { isActive } });
  }

  async toggleAllCities(isActive: boolean) {
    return this.prisma.city.updateMany({ data: { isActive } });
  }

  // Per-city counts for the admin city-management dashboard. Sellers/technicians are matched
  // by their stored city string against City.name (case-insensitive) — the same loose-matching
  // approach already used elsewhere in this codebase (e.g. vendors.module.ts availableJobs()).
  async cityStats() {
    const cities = await this.prisma.city.findMany({ orderBy: { name: 'asc' } });
    const [sellers, technicians, products] = await Promise.all([
      this.prisma.productVendor.findMany({ where: { city: { not: null } }, select: { city: true } }),
      this.prisma.serviceVendor.findMany({ select: { baseCity: true } }),
      this.prisma.product.findMany({ where: { vendor: { city: { not: null } } }, select: { vendor: { select: { city: true } } } }),
    ]);

    const norm = (s: string | null | undefined) => (s || '').trim().toLowerCase();
    const countBy = <T,>(items: T[], keyFn: (item: T) => string) => {
      const map = new Map<string, number>();
      for (const item of items) {
        const key = keyFn(item);
        if (!key) continue;
        map.set(key, (map.get(key) || 0) + 1);
      }
      return map;
    };
    const sellerMap = countBy(sellers, (s) => norm(s.city));
    const technicianMap = countBy(technicians, (t) => norm(t.baseCity));
    const productMap = countBy(products, (p) => norm(p.vendor?.city));

    const perCity = cities.map((c) => ({
      name: c.name,
      isActive: c.isActive,
      sellerCount: sellerMap.get(norm(c.name)) || 0,
      technicianCount: technicianMap.get(norm(c.name)) || 0,
      productCount: productMap.get(norm(c.name)) || 0,
      serviceAvailability: (c.activeServiceKeys || []).length,
    }));

    const activeCities = cities.filter((c) => c.isActive).length;
    return {
      totalCities: cities.length,
      activeCities,
      inactiveCities: cities.length - activeCities,
      launchMode: activeCities <= 1 ? 'SINGLE_CITY' : 'MULTI_CITY',
      cities: perCity,
    };
  }

  // ─── Service Categories ──────────────────────────────────────────────

  async listAllCategories() {
    return this.prisma.serviceCategory.findMany({
      include: { services: { where: { isActive: true }, orderBy: { name: 'asc' }, select: { id: true, name: true, basePrice: true, originalPrice: true, durationMinutes: true, isPopular: true } } },
      orderBy: { sortOrder: 'asc' },
    });
  }

  async createCategory(data: any) {
    assertServiceModel(data);
    assertNoNewInlineImages([data.logoUrl, data.imageUrl]);
    const slug = data.slug || slugify(data.name);
    const created = await this.prisma.serviceCategory.create({ data: { ...data, slug, seoKeywords: data.seoKeywords || [] } });
    if (touchesAny(data, ['logoUrl', 'imageUrl'])) await this.linkMedia(MediaEntityType.CATEGORY, created.id, created.logoUrl, created.imageUrl);
    return created;
  }

  async updateCategory(id: string, data: any) {
    const existing = await this.prisma.serviceCategory.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Category not found');
    assertServiceModel(data);
    assertNoNewInlineImages([data.logoUrl, data.imageUrl], [existing.logoUrl, existing.imageUrl]);
    if (data.name && !data.slug) data.slug = slugify(data.name);
    const updated = await this.prisma.serviceCategory.update({ where: { id }, data });
    if (touchesAny(data, ['logoUrl', 'imageUrl'])) await this.linkMedia(MediaEntityType.CATEGORY, id, updated.logoUrl, updated.imageUrl);
    return updated;
  }

  async deleteCategory(id: string) {
    const svcCount = await this.prisma.service.count({ where: { categoryId: id } });
    if (svcCount > 0) throw new BadRequestException(`Cannot delete: ${svcCount} services use this category. Disable it instead.`);
    return this.prisma.serviceCategory.delete({ where: { id } });
  }

  async forceDeleteCategory(id: string) {
    const cat = await this.prisma.serviceCategory.findUnique({ where: { id } });
    if (!cat) throw new NotFoundException('Category not found');
    const services = await this.prisma.service.findMany({ where: { categoryId: id }, select: { id: true } });
    const svcIds = services.map(s => s.id);
    if (svcIds.length > 0) {
      await this.prisma.order.updateMany({ where: { serviceId: { in: svcIds } }, data: { serviceId: null } });
      await this.prisma.cityService.deleteMany({ where: { serviceId: { in: svcIds } } });
      await this.prisma.service.deleteMany({ where: { id: { in: svcIds } } });
    }
    await this.prisma.serviceCategory.delete({ where: { id } });
    return { deleted: true, categoryName: cat.name, servicesRemoved: svcIds.length };
  }

  async bulkUpdateCategories(ids: string[], data: { isActive?: boolean }) {
    return this.prisma.serviceCategory.updateMany({ where: { id: { in: ids } }, data });
  }

  // ─── Sub-Categories ───────────────────────────────────────────────────

  async listSubCategories(categoryId?: string) {
    return this.prisma.subCategory.findMany({
      where: categoryId ? { categoryId } : {},
      include: { category: { select: { name: true, key: true } }, _count: { select: { services: true } } },
      orderBy: [{ categoryId: 'asc' }, { sortOrder: 'asc' }],
    });
  }

  async createSubCategory(data: any) {
    assertNoNewInlineImages(data.imageUrl);
    const slug = data.slug || slugify(data.name);
    const created = await this.prisma.subCategory.create({ data: { ...data, slug }, include: { category: true } });
    if (touchesAny(data, ['imageUrl'])) await this.linkMedia(MediaEntityType.SUBCATEGORY, created.id, created.imageUrl);
    return created;
  }

  async updateSubCategory(id: string, data: any) {
    const existing = await this.prisma.subCategory.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Sub-category not found');
    assertNoNewInlineImages(data.imageUrl, existing.imageUrl);
    if (data.name && !data.slug) data.slug = slugify(data.name);
    const updated = await this.prisma.subCategory.update({ where: { id }, data, include: { category: true } });
    if (touchesAny(data, ['imageUrl'])) await this.linkMedia(MediaEntityType.SUBCATEGORY, id, updated.imageUrl);
    return updated;
  }

  async deleteSubCategory(id: string) {
    const svcCount = await this.prisma.service.count({ where: { subCategoryId: id } });
    if (svcCount > 0) throw new BadRequestException(`Cannot delete: ${svcCount} services use this sub-category. Disable it instead.`);
    return this.prisma.subCategory.delete({ where: { id } });
  }

  async bulkUpdateSubCategories(ids: string[], data: { isActive?: boolean }) {
    return this.prisma.subCategory.updateMany({ where: { id: { in: ids } }, data });
  }

  // ─── Services ───────────────────────────────────────────────────────

  async listAllServices(opts: { categoryId?: string; q?: string; isActive?: boolean; limit?: number; offset?: number } = {}) {
    return this.prisma.service.findMany({
      where: {
        ...(opts.categoryId ? { categoryId: opts.categoryId } : {}),
        ...(opts.isActive !== undefined ? { isActive: opts.isActive } : {}),
        ...(opts.q ? { OR: [{ name: { contains: opts.q, mode: 'insensitive' } }, { description: { contains: opts.q, mode: 'insensitive' } }] } : {}),
      },
      include: { category: { select: { name: true, key: true } }, subCategory: { select: { name: true, key: true } }, cityServices: { select: { cityId: true, isActive: true, customPrice: true } }, variantGroup: { select: { id: true, name: true } } },
      orderBy: { createdAt: 'desc' },
      take: opts.limit || 200,
      skip: opts.offset || 0,
    });
  }

  async createService(data: any) {
    const slug = slugify(data.name) + '-' + Date.now();
    const { cities, ...rest } = withoutVariantFields(data);
    assertNoNewInlineImages([rest.imageUrl, rest.images]);
    const created = await this.prisma.service.create({
      data: { ...rest, slug, requiredSkills: rest.requiredSkills || [], images: rest.images || [], seoKeywords: rest.seoKeywords || [] },
      include: { category: true, subCategory: true },
    });
    if (touchesAny(rest, ['imageUrl', 'images'])) await this.linkMedia(MediaEntityType.SERVICE, created.id, created.imageUrl, created.images);
    return created;
  }

  async updateService(id: string, data: any) {
    const existing = await this.prisma.service.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Service not found');
    const { cities, ...rest } = withoutVariantFields(data);
    assertNoNewInlineImages([rest.imageUrl, rest.images], [existing.imageUrl, existing.images]);
    const updated = await this.prisma.service.update({ where: { id }, data: rest, include: { category: true, subCategory: true } });
    if (touchesAny(rest, ['imageUrl', 'images'])) await this.linkMedia(MediaEntityType.SERVICE, id, updated.imageUrl, updated.images);
    return updated;
  }

  async deleteService(id: string) {
    const orderCount = await this.prisma.order.count({ where: { serviceId: id } });
    if (orderCount > 0) return this.prisma.service.update({ where: { id }, data: { isActive: false } });
    return this.prisma.service.delete({ where: { id } });
  }

  // Regular admins use this instead of deleteService() directly.
  async suspendService(id: string) {
    const service = await this.prisma.service.findUnique({ where: { id } });
    if (!service) throw new NotFoundException('Service not found');
    return this.prisma.service.update({ where: { id }, data: { isActive: false } });
  }

  // ─── Service Pricing (Admin → Service Pricing screen) ─────────────────
  // Per-service, per-city, per-tier price sheet. STANDARD-tier rows feed real
  // checkout pricing via CitiesService.getServicePrice() — see that method's doc
  // comment for the full precedence chain. All money fields are validated here,
  // server-side, never trusting whatever the admin form happened to send.

  async listServicePricing(q?: string) {
    return this.prisma.servicePricing.findMany({
      where: q ? { service: { name: { contains: q, mode: 'insensitive' } } } : {},
      include: { service: { select: { id: true, name: true } }, city: { select: { id: true, name: true } } },
      orderBy: [{ service: { name: 'asc' } }, { tier: 'asc' }],
    });
  }

  /** Shared validation for create/update — never trust client-supplied money/duration values. */
  private validateServicePricingInput(data: any) {
    const basePrice = Number(data.basePrice);
    if (!Number.isFinite(basePrice) || basePrice <= 0) {
      throw new BadRequestException('Base price must be a positive number');
    }
    let discountedPrice: number | null | undefined = undefined;
    if (data.discountedPrice !== undefined && data.discountedPrice !== null && data.discountedPrice !== '') {
      discountedPrice = Number(data.discountedPrice);
      if (!Number.isFinite(discountedPrice) || discountedPrice <= 0) {
        throw new BadRequestException('Discounted price must be a positive number');
      }
      if (discountedPrice > basePrice) {
        throw new BadRequestException('Discounted price cannot be higher than the base price');
      }
    } else if (data.discountedPrice === null || data.discountedPrice === '') {
      discountedPrice = null; // explicit clear
    }
    let duration: number | null | undefined = undefined;
    if (data.duration !== undefined && data.duration !== null && data.duration !== '') {
      duration = Number(data.duration);
      if (!Number.isInteger(duration) || duration <= 0) {
        throw new BadRequestException('Duration must be a positive whole number of minutes');
      }
    } else if (data.duration === null || data.duration === '') {
      duration = null;
    }
    const tier = data.tier && ['STANDARD', 'PREMIUM', 'ECONOMY'].includes(data.tier) ? data.tier : 'STANDARD';
    return { basePrice, discountedPrice, duration, tier };
  }

  async createServicePricing(data: any) {
    if (!data.serviceId) throw new BadRequestException('Service is required');
    const service = await this.prisma.service.findUnique({ where: { id: data.serviceId } });
    if (!service) throw new NotFoundException('Service not found');
    const cityId = data.cityId || null;
    if (cityId) {
      const city = await this.prisma.city.findUnique({ where: { id: cityId } });
      if (!city) throw new NotFoundException('City not found');
    }
    const { basePrice, discountedPrice, duration, tier } = this.validateServicePricingInput(data);

    const existing = await this.prisma.servicePricing.findFirst({ where: { serviceId: data.serviceId, cityId, tier } });
    if (existing) {
      throw new BadRequestException(`A ${tier} pricing row already exists for this service in ${cityId ? 'this city' : 'All Cities'} — edit it instead of creating a duplicate`);
    }

    return this.prisma.servicePricing.create({
      data: { serviceId: data.serviceId, cityId, tier, basePrice, discountedPrice: discountedPrice ?? undefined, duration: duration ?? undefined },
      include: { service: { select: { id: true, name: true } }, city: { select: { id: true, name: true } } },
    });
  }

  async updateServicePricing(id: string, data: any) {
    const existing = await this.prisma.servicePricing.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Pricing row not found');

    const serviceId = data.serviceId || existing.serviceId;
    if (data.serviceId) {
      const service = await this.prisma.service.findUnique({ where: { id: serviceId } });
      if (!service) throw new NotFoundException('Service not found');
    }
    const cityId = data.cityId !== undefined ? (data.cityId || null) : existing.cityId;
    if (cityId) {
      const city = await this.prisma.city.findUnique({ where: { id: cityId } });
      if (!city) throw new NotFoundException('City not found');
    }
    const { basePrice, discountedPrice, duration, tier } = this.validateServicePricingInput({
      basePrice: data.basePrice !== undefined ? data.basePrice : existing.basePrice,
      discountedPrice: data.discountedPrice !== undefined ? data.discountedPrice : existing.discountedPrice,
      duration: data.duration !== undefined ? data.duration : existing.duration,
      tier: data.tier || existing.tier,
    });

    const dup = await this.prisma.servicePricing.findFirst({ where: { serviceId, cityId, tier, id: { not: id } } });
    if (dup) {
      throw new BadRequestException(`A ${tier} pricing row already exists for this service in ${cityId ? 'this city' : 'All Cities'}`);
    }

    return this.prisma.servicePricing.update({
      where: { id },
      data: { serviceId, cityId, tier, basePrice, discountedPrice, duration },
      include: { service: { select: { id: true, name: true } }, city: { select: { id: true, name: true } } },
    });
  }

  async deleteServicePricing(id: string) {
    const existing = await this.prisma.servicePricing.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Pricing row not found');
    return this.prisma.servicePricing.delete({ where: { id } });
  }

  // ─── Delete Requests — regular admins request, SUPER_ADMIN approves ──────

  private async resolveDeleteTargetLabel(targetType: DeleteTargetType, targetId: string): Promise<string> {
    if (targetType === DeleteTargetType.CUSTOMER) {
      const u = await this.prisma.user.findUnique({ where: { id: targetId }, select: { name: true, phone: true, role: true } });
      if (!u || u.role !== 'CUSTOMER') throw new NotFoundException('Customer not found');
      return `${u.name} (${u.phone})`;
    }
    if (targetType === DeleteTargetType.SERVICE_VENDOR) {
      const v = await this.prisma.serviceVendor.findUnique({ where: { id: targetId } });
      if (!v) throw new NotFoundException('Partner not found');
      return v.businessName || v.fullName;
    }
    if (targetType === DeleteTargetType.PRODUCT_VENDOR) {
      const v = await this.prisma.productVendor.findUnique({ where: { id: targetId } });
      if (!v) throw new NotFoundException('Seller not found');
      return v.businessName;
    }
    const s = await this.prisma.service.findUnique({ where: { id: targetId } });
    if (!s) throw new NotFoundException('Service not found');
    return s.name;
  }

  private async hardDeleteTarget(targetType: DeleteTargetType, targetId: string) {
    // A customer's own "Delete my account": erase personal data, keep orders/invoices (GST records).
    if (targetType === DeleteTargetType.CUSTOMER) return anonymizeCustomer(this.prisma, targetId);
    if (targetType === DeleteTargetType.SERVICE_VENDOR) return this.deleteServiceVendorDirect(targetId);
    if (targetType === DeleteTargetType.PRODUCT_VENDOR) return this.deleteProductVendorDirect(targetId);
    return this.deleteService(targetId);
  }

  async createDeleteRequest(requestedBy: string, targetType: DeleteTargetType, targetId: string, reason?: string) {
    const targetLabel = await this.resolveDeleteTargetLabel(targetType, targetId);
    // Suspend immediately — a pending delete request should stop the entity from
    // being used/booked while it's awaiting the master admin's decision.
    if (targetType === DeleteTargetType.SERVICE_VENDOR) await this.suspendVendor(targetId);
    if (targetType === DeleteTargetType.PRODUCT_VENDOR) await this.suspendProductVendor(targetId);
    if (targetType === DeleteTargetType.SERVICE) await this.suspendService(targetId);
    return this.prisma.deleteRequest.create({
      data: { targetType, targetId, targetLabel, reason: reason || null, requestedBy },
    });
  }

  async listDeleteRequests(status?: string) {
    return this.prisma.deleteRequest.findMany({
      where: status ? { status: status as any } : {},
      include: {
        requester: { select: { name: true, phone: true } },
        reviewer: { select: { name: true, phone: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async approveDeleteRequest(id: string, reviewedBy: string, reviewNote?: string) {
    const req = await this.prisma.deleteRequest.findUnique({ where: { id } });
    if (!req) throw new NotFoundException('Delete request not found');
    if (req.status !== 'PENDING') throw new BadRequestException('This request was already reviewed');
    await this.hardDeleteTarget(req.targetType, req.targetId);
    const updated = await this.prisma.deleteRequest.update({
      where: { id },
      data: { status: 'APPROVED', reviewedBy, reviewNote: reviewNote || null, reviewedAt: new Date() },
    });
    await logAudit(this.prisma, {
      actorId: reviewedBy, actorRole: UserRole.SUPER_ADMIN, action: 'DELETE_REQUEST_APPROVED',
      targetType: req.targetType, targetId: req.targetId, metadata: { deleteRequestId: id, reviewNote },
    });
    return updated;
  }

  async rejectDeleteRequest(id: string, reviewedBy: string, reviewNote?: string) {
    const req = await this.prisma.deleteRequest.findUnique({ where: { id } });
    if (!req) throw new NotFoundException('Delete request not found');
    if (req.status !== 'PENDING') throw new BadRequestException('This request was already reviewed');
    const updated = await this.prisma.deleteRequest.update({
      where: { id },
      data: { status: 'REJECTED', reviewedBy, reviewNote: reviewNote || null, reviewedAt: new Date() },
    });
    await logAudit(this.prisma, {
      actorId: reviewedBy, actorRole: UserRole.SUPER_ADMIN, action: 'DELETE_REQUEST_REJECTED',
      targetType: req.targetType, targetId: req.targetId, metadata: { deleteRequestId: id, reviewNote },
    });
    return updated;
  }

  async bulkUpdateServices(ids: string[], data: { isActive?: boolean }) {
    return this.prisma.service.updateMany({ where: { id: { in: ids } }, data });
  }

  // Dev/seed-reset utility only — never callable in production. Financial records
  // (Invoice rows especially) must never be hard-deleted once real orders/GST invoices
  // exist; this bulk-wipe is only safe against a throwaway dev/staging database, and has
  // no confirming UI anywhere (no frontend call site references this route at all — it's
  // reachable only by calling the API directly). Gated the same way main.ts already gates
  // its own dev-only behaviour (`process.env.NODE_ENV !== 'production'`), plus an audit log
  // for the non-production case so a dev/staging wipe is still traceable to who ran it.
  async deleteAllOrders(adminId: string, adminRole: UserRole) {
    if (process.env.NODE_ENV === 'production') {
      throw new ForbiddenException('This operation is disabled in production — orders and invoices are financial records and must never be bulk-deleted.');
    }
    await logAudit(this.prisma, { actorId: adminId, actorRole: adminRole, action: 'DELETE_ALL_ORDERS_DEV_ONLY' });
    await this.prisma.review.deleteMany({});
    await this.prisma.invoice.deleteMany({});
    const result = await this.prisma.order.deleteMany({});
    return { deleted: result.count };
  }

  async deleteAllServices() {
    await this.prisma.cityService.deleteMany({});
    const result = await this.prisma.service.deleteMany({});
    return { deleted: result.count };
  }

  // City-wise service assignment
  async listServiceCities(serviceId: string) {
    const cities = await this.prisma.city.findMany({ where: { isActive: true }, orderBy: { name: 'asc' } });
    const assignments = await this.prisma.cityService.findMany({ where: { serviceId } });
    const map = new Map(assignments.map((a) => [a.cityId, a]));
    return cities.map((c) => ({ ...c, assignment: map.get(c.id) || null }));
  }

  async upsertServiceCity(serviceId: string, cityId: string, data: { isActive: boolean; customPrice?: number | null }) {
    return this.prisma.cityService.upsert({
      where: { cityId_serviceId: { cityId, serviceId } },
      create: { cityId, serviceId, isActive: data.isActive, customPrice: data.customPrice ?? null },
      update: { isActive: data.isActive, customPrice: data.customPrice ?? null },
    });
  }

  async exportServices() {
    return this.prisma.service.findMany({
      include: { category: { select: { name: true, key: true } } },
      orderBy: [{ category: { name: 'asc' } }, { name: 'asc' }],
    });
  }

  // ─── Product Categories ──────────────────────────────────────────────

  async listProductCategories() {
    return this.prisma.productCategory.findMany({ orderBy: { sortOrder: 'asc' } });
  }

  async createProductCategory(data: { key: string; name: string; icon?: string; sortOrder?: number }) {
    return this.prisma.productCategory.create({ data });
  }

  async updateProductCategory(id: string, data: { name?: string; icon?: string; sortOrder?: number; isActive?: boolean }) {
    return this.prisma.productCategory.update({ where: { id }, data });
  }

  async deleteProductCategory(id: string) {
    const count = await this.prisma.product.count({ where: { categoryId: id } });
    if (count > 0) throw new BadRequestException(`Cannot delete: ${count} products in this category`);
    return this.prisma.productCategory.delete({ where: { id } });
  }

  // ─── Products ───────────────────────────────────────────────────────

  async adminListProducts(opts: { q?: string; categoryId?: string; isActive?: boolean; lowStock?: boolean; limit?: number; offset?: number }) {
    return this.prisma.product.findMany({
      where: {
        ...(opts.categoryId ? { categoryId: opts.categoryId } : {}),
        ...(opts.isActive !== undefined ? { isActive: opts.isActive } : {}),
        // Same low-stock threshold already used elsewhere (seller dashboard's lowStockCount,
        // vendors.module.ts:509, and seller.html:583) — kept consistent rather than inventing
        // a second, different definition of "low stock" for the admin view.
        ...(opts.lowStock ? { stock: { lte: 5 } } : {}),
        ...(opts.q ? { OR: [{ name: { contains: opts.q, mode: 'insensitive' } }, { sku: { contains: opts.q, mode: 'insensitive' } }, { brand: { contains: opts.q, mode: 'insensitive' } }] } : {}),
      },
      include: {
        vendor: { select: { businessName: true, status: true } },
        category: { select: { name: true, key: true } },
        _count: { select: { cityProducts: { where: { isActive: true } } } },
        variantGroup: { select: { id: true, name: true } },
      },
      orderBy: opts.lowStock ? { stock: 'asc' } : { createdAt: 'desc' },
      take: opts.limit || 100,
      skip: opts.offset || 0,
    });
  }

  async adminCreateProduct(data: any) {
    const slug = slugify(data.name) + '-' + Date.now();
    const sku = data.sku || 'RMNT-' + Date.now();
    // cityIds isn't a Product column — it drives CityProduct rows via the products module's
    // syncCityCoverage (same helper the seller-facing create/update endpoints use).
    const { cityIds, ...productData } = withoutVariantFields(data);
    assertNoNewInlineImages(data.images);
    const product = await this.prisma.product.create({
      data: { ...productData, slug, sku, images: data.images || [], seoKeywords: data.seoKeywords || [], aiEnhancedImgs: [] },
      include: { category: { select: { name: true } } },
    });
    if ((data.coverageType === 'SELECTED_CITIES' || data.coverageType === 'ZONES') && Array.isArray(cityIds)) {
      await this.syncProductCityCoverage(product.id, cityIds);
    }
    if (touchesAny(data, ['images'])) await this.linkMedia(MediaEntityType.PRODUCT, product.id, product.images);
    return product;
  }

  async adminUpdateProduct(id: string, data: any) {
    const existing = await this.prisma.product.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Product not found');
    const { cityIds, ...productData } = withoutVariantFields(data);
    assertNoNewInlineImages(data.images, existing.images);
    const updated = await this.prisma.product.update({ where: { id }, data: productData, include: { category: { select: { name: true } } } });
    if ((data.coverageType === 'SELECTED_CITIES' || data.coverageType === 'ZONES') && Array.isArray(cityIds)) {
      await this.syncProductCityCoverage(id, cityIds);
    }
    if (touchesAny(data, ['images'])) await this.linkMedia(MediaEntityType.PRODUCT, id, updated.images);
    return updated;
  }

  // Same replace-semantics helper as ProductsService.syncCityCoverage in products.module.ts
  // (duplicated rather than cross-module-imported — these are separate domain modules by
  // this codebase's established single-file-per-module convention).
  async syncProductCityCoverage(productId: string, cityIds: string[]) {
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

  async adminDeleteProduct(id: string) {
    const orderCount = await this.prisma.orderItem.count({ where: { productId: id } });
    if (orderCount > 0) return this.prisma.product.update({ where: { id }, data: { isActive: false } });
    return this.prisma.product.delete({ where: { id } });
  }

  async bulkUpdateProducts(ids: string[], data: { isActive?: boolean }) {
    return this.prisma.product.updateMany({ where: { id: { in: ids } }, data });
  }

  // City-wise product assignment
  async listProductCities(productId: string) {
    const cities = await this.prisma.city.findMany({ where: { isActive: true }, orderBy: { name: 'asc' } });
    const assignments = await this.prisma.cityProduct.findMany({ where: { productId } });
    const map = new Map(assignments.map((a) => [a.cityId, a]));
    return cities.map((c) => ({ ...c, assignment: map.get(c.id) || null }));
  }

  async upsertProductCity(productId: string, cityId: string, data: { isActive: boolean; customPrice?: number | null; stock?: number }) {
    return this.prisma.cityProduct.upsert({
      where: { cityId_productId: { cityId, productId } },
      create: { cityId, productId, isActive: data.isActive, customPrice: data.customPrice ?? null, stock: data.stock ?? 0 },
      update: { isActive: data.isActive, customPrice: data.customPrice ?? null, stock: data.stock ?? 0 },
    });
  }

  async exportProducts() {
    return this.prisma.product.findMany({
      include: { category: { select: { name: true, key: true } } },
      orderBy: [{ category: { name: 'asc' } }, { name: 'asc' }],
    });
  }

  // ─── AI Content Generation ───────────────────────────────────────────

  async generateAiContent(type: 'SERVICE' | 'PRODUCT' | 'CATEGORY', name: string, context?: string): Promise<{
    description: string; seoTitle: string; seoDesc: string; seoKeywords: string[];
    inclusions?: string[]; exclusions?: string[]; faq: { q: string; a: string }[];
  }> {
    if (this.openaiKey) {
      try {
        const prompt = `Generate content for a Remont India home services listing:
Type: ${type}
Name: ${name}
${context ? `Context: ${context}` : ''}

Return JSON with:
- description: 2-3 sentence customer-friendly, conversion-focused professional description (60-80 words)
- seoTitle: strong SEO title, 50-60 characters exactly. Include the literal token "{city}" where a
  city name would naturally go (e.g. "${name} in {city} | Remont India") so the SAME title can be
  reused for every city we serve just by substituting the token — never hardcode one specific city.
- seoDesc: meta description, 150-160 characters exactly. Also include "{city}" if a city name
  would naturally appear, for the same reason.
- seoKeywords: array of 5-8 relevant, SEO-optimized keywords
- inclusions: array of 4-6 short bullet points of what's included in this service/product
- exclusions: array of 2-4 short bullet points of what's NOT included (e.g. spare parts, materials, exclusions)
- faq: array of 4 objects with {q, a} — common customer questions and answers`;

        // Shared AI budget (reserved before the call); a refusal falls back to the template below.
        const raw = await completeWithinBudget(this.aiLimits, {
          identityKey: 'admin-content', apiKey: this.openaiKey, model: this.openaiModel, maxTokens: 500, jsonMode: true,
          messages: [
            { role: 'system', content: 'You are a marketing copywriter for Remont India home services. Return only valid JSON.' },
            { role: 'user', content: prompt },
          ],
        });
        return parseAiJson(raw);
      } catch (e) {
        this.logger.warn(`AI content generation failed, using template: ${e.message}`);
      }
    }

    // Fallback: template-based content
    const description = `Experience premium ${name} by Remont India's certified professionals. Our experts use industry-grade equipment and follow quality-checked processes to deliver exceptional results. Book in minutes, get service at your doorstep — 100% satisfaction guaranteed.`;
    // {city} is a literal template token, substituted client-side per the customer's
    // selected city (see _applyServiceCitySeo() in index.html) — never one hardcoded city.
    const seoTitle = `${name} in {city} | Remont India`.slice(0, 60);
    const seoDesc = `Book ${name} in {city} with Remont India. Certified professionals, doorstep service, 100% satisfaction guarantee, GST invoice.`.slice(0, 160);
    const seoKeywords = [name.toLowerCase(), 'home service', 'doorstep service', 'remont india', 'book online', `${name.toLowerCase()} price`, `best ${name.toLowerCase()}`];
    const inclusions = [
      `Professional ${name} by a certified technician`,
      'Pre-service inspection and diagnosis',
      'Standard tools and equipment',
      'Post-service quality check',
      'Digital service report',
    ];
    const exclusions = [
      'Spare parts and replacement materials (charged separately, on approval)',
      'Structural or civil work beyond the scope of this service',
    ];
    const faq = [
      { q: `How long does ${name} take?`, a: 'Our certified technicians typically complete the service in 60–90 minutes depending on the scope of work.' },
      { q: `Is ${name} available in my city?`, a: 'We are available in Mumbai, Delhi, Bangalore, Hyderabad, Pune, Chennai, Kolkata, Ahmedabad, Jaipur, Lucknow, and Indore.' },
      { q: `What is included in ${name}?`, a: `The ${name} package includes a thorough inspection, cleaning, repair if required, and a service report. All work is backed by a 30-day service guarantee.` },
      { q: `How do I book ${name}?`, a: 'Visit remontindia.com, select your city and service, choose a time slot, and pay online. Our professional will arrive at the scheduled time.' },
    ];
    return { description, seoTitle, seoDesc, seoKeywords, inclusions, exclusions, faq };
  }

  /**
   * Basic tab "AI Generate Service Details": ONE AI call → description + what's included +
   * not included, for the exact service in the form (see service-details-ai.ts for the scope
   * rules and validation). Returns text only — never saves — and, unlike generateAiContent,
   * never falls back to template copy: a failure is an error the admin sees.
   */
  async generateServiceDetails(input: ServiceDetailsAiInput): Promise<ServiceDetailsAiResult> {
    const ctx = normalizeServiceDetailsInput(input);
    if (!this.openaiKey) throw new ServiceUnavailableException('AI generation is not configured on the server.');

    let raw: string;
    try {
      raw = await completeWithinBudget(this.aiLimits, {
        identityKey: 'admin-content', apiKey: this.openaiKey, model: this.openaiModel,
        messages: buildServiceDetailsMessages(ctx), maxTokens: 700, temperature: 0.3, jsonMode: true,
      });
    } catch (e) {
      if (e instanceof AiBudgetRefusedError) {
        throw new ServiceUnavailableException("AI generation is unavailable right now (today's AI budget reached, usage tracking offline, or the configured model isn't approved).");
      }
      this.logger.warn(`Service details AI request failed: ${String(e?.message || e).slice(0, 300)}`);
      throw new BadGatewayException('The AI service could not be reached. Please try again.');
    }

    try {
      return validateServiceDetailsAiOutput(raw);
    } catch (e) {
      if (!(e instanceof InvalidServiceDetailsAiOutput)) throw e;
      this.logger.warn(`Service details AI returned invalid output (${e.message}); ${raw?.length || 0} chars: ${String(raw || '').slice(0, 200)}`);
      throw new BadGatewayException('The AI returned an invalid response. Your fields were not changed — please try again.');
    }
  }

  /**
   * "Generate for all empty services" — one click fills the 196/222 services that
   * already have a basic description but zero SEO/inclusions content (or any other
   * still-missing field), without touching services an admin has already filled in
   * manually. Bounded to `limit` per call (default 20) so one HTTP request can't run
   * long enough to time out against 200+ services — the admin button just reports how
   * many are left and can be clicked again.
   */
  async bulkGenerateAiContent(limit = 20) {
    const services = await this.prisma.service.findMany({
      where: {
        OR: [
          { seoTitle: null }, { seoTitle: '' },
          { inclusions: { equals: [] } },
        ],
      },
      take: limit,
    });
    let processed = 0;
    for (const svc of services) {
      try {
        const ai = await this.generateAiContent('SERVICE', svc.name);
        await this.prisma.service.update({
          where: { id: svc.id },
          data: {
            description: svc.description || ai.description,
            seoTitle: svc.seoTitle || ai.seoTitle,
            seoDesc: svc.seoDesc || ai.seoDesc,
            seoKeywords: svc.seoKeywords?.length ? svc.seoKeywords : ai.seoKeywords,
            inclusions: svc.inclusions?.length ? svc.inclusions : (ai.inclusions || []),
            exclusions: svc.exclusions?.length ? svc.exclusions : (ai.exclusions || []),
            faqJson: (svc.faqJson as any) || ai.faq,
          },
        });
        processed++;
      } catch (e) {
        this.logger.warn(`Bulk AI generate failed for service ${svc.id}: ${e.message}`);
      }
    }
    const remaining = await this.prisma.service.count({
      where: { OR: [{ seoTitle: null }, { seoTitle: '' }, { inclusions: { equals: [] } }] },
    });
    return { processed, remaining };
  }

  // ─── Banners (CMS) ──────────────────────────────────────────────────

  async listBanners() {
    return this.prisma.homeBanner.findMany({ orderBy: { sortOrder: 'asc' } });
  }

  async createBanner(data: { title: string; subtitle?: string; ctaText?: string; ctaUrl?: string; imageUrl?: string; bgColor?: string; tag?: string; sortOrder?: number; cityFilter?: string[] }) {
    assertNoNewInlineImages(data.imageUrl);
    const created = await this.prisma.homeBanner.create({ data: { ...data, cityFilter: data.cityFilter || [] } });
    if (touchesAny(data, ['imageUrl'])) await this.linkMedia(MediaEntityType.BANNER, created.id, created.imageUrl);
    return created;
  }

  async updateBanner(id: string, data: { title?: string; subtitle?: string; ctaText?: string; ctaUrl?: string; imageUrl?: string; bgColor?: string; tag?: string; sortOrder?: number; isActive?: boolean; cityFilter?: string[] }) {
    await this.guardInlineImages([data.imageUrl], () => this.prisma.homeBanner.findUnique({ where: { id } }).then((b) => b?.imageUrl));
    const updated = await this.prisma.homeBanner.update({ where: { id }, data });
    if (touchesAny(data, ['imageUrl'])) await this.linkMedia(MediaEntityType.BANNER, id, updated.imageUrl);
    return updated;
  }

  async deleteBanner(id: string) {
    return this.prisma.homeBanner.delete({ where: { id } });
  }

  // ─── Commission Rules (Task 9) ───────────────────────────────────────
  // CRUD for CommissionRule; actual resolution logic lives in resolveCommission()
  // (common/index.ts), shared with every order-creation path so admin edits here
  // take effect on the NEXT booking without touching past orders (which keep their
  // snapshotted commissionRuleId/commissionRuleLabel — see Order in schema.prisma).

  async listCommissionRules(scope?: string, categoryId?: string, serviceId?: string, cityId?: string, ruleType?: string) {
    return this.prisma.commissionRule.findMany({
      where: {
        ...(ruleType && COMMISSION_RULE_TYPES.includes(ruleType as any) ? { ruleType: ruleType as any } : {}),
        ...(scope ? { scope: scope as any } : {}),
        ...(categoryId ? { categoryId } : {}),
        ...(serviceId ? { serviceId } : {}),
        ...(cityId ? { cityId } : {}),
      },
      include: {
        category: { select: { name: true } },
        service: { select: { name: true } },
        city: { select: { name: true } },
      },
      orderBy: [{ scope: 'asc' }, { priority: 'desc' }],
    });
  }

  /**
   * Whitelisted, validated CommissionRule data — the request body is never passed to Prisma as
   * is (it used to be: any column, any value). The same table holds the commission, minimum
   * charge and cancellation charge rules (ruleType); the two new types are flat ₹ amounts.
   */
  private async validateCommissionRuleInput(input: any, existing?: any) {
    const pick = (k: string) => (input?.[k] !== undefined ? input[k] : existing?.[k]);
    const data: any = {};
    for (const k of ['ruleType', 'scope', 'categoryId', 'serviceId', 'cityId', 'commissionType', 'value', 'minimumAmount', 'slabJson', 'priority', 'stackable', 'isActive', 'validFrom', 'validTo',
      'feeName', 'feeDisplayName', 'feeCondition', 'feeAppliesTo', 'feeBeneficiary', 'feeSac', 'nightStartHour', 'nightEndHour']) {
      if (input?.[k] !== undefined) data[k] = input[k];
    }
    const ruleType = pick('ruleType') ?? 'COMMISSION';
    const scope = pick('scope');
    const commissionType = pick('commissionType');
    if (!COMMISSION_RULE_TYPES.includes(ruleType)) throw new BadRequestException(`ruleType must be one of ${COMMISSION_RULE_TYPES.join(', ')}`);
    if (!['CATEGORY', 'SERVICE'].includes(scope)) throw new BadRequestException('scope must be CATEGORY or SERVICE');
    if (scope === 'CATEGORY' && !pick('categoryId')) throw new BadRequestException('categoryId is required for a CATEGORY-scoped rule');
    if (scope === 'SERVICE' && !pick('serviceId')) throw new BadRequestException('serviceId is required for a SERVICE-scoped rule');
    if (!['PERCENTAGE', 'FLAT', 'SLAB'].includes(commissionType)) throw new BadRequestException('commissionType must be PERCENTAGE, FLAT or SLAB');
    const value = Number(pick('value') ?? 0);
    if (!Number.isFinite(value) || value < 0) throw new BadRequestException('value must be a non-negative number');
    if (commissionType === 'PERCENTAGE' && value > 100) throw new BadRequestException('A percentage rule cannot exceed 100');
    if (data.priority !== undefined && !Number.isInteger(Number(data.priority))) throw new BadRequestException('priority must be a whole number');
    const validFrom = pick('validFrom') ? new Date(pick('validFrom')) : null;
    const validTo = pick('validTo') ? new Date(pick('validTo')) : null;
    if ((validFrom && isNaN(+validFrom)) || (validTo && isNaN(+validTo))) throw new BadRequestException('validFrom/validTo must be valid dates');
    if (validFrom && validTo && validTo <= validFrom) throw new BadRequestException('validTo must be after validFrom');
    // minimumAmount: only for a PERCENTAGE cancellation penalty ("X%, minimum ₹Y").
    const minimumAmount = pick('minimumAmount');
    const hasMinimum = minimumAmount !== undefined && minimumAmount !== null && minimumAmount !== '';
    if (hasMinimum) {
      if (ruleType !== 'CANCELLATION_CHARGE' || commissionType !== 'PERCENTAGE') {
        throw new BadRequestException('minimumAmount applies only to a percentage CANCELLATION_CHARGE rule');
      }
      if (!Number.isFinite(Number(minimumAmount)) || Number(minimumAmount) < 0) throw new BadRequestException('minimumAmount must be a non-negative number');
    }
    let feeName: string | null = null;
    if (ruleType === 'ADDITIONAL_FEE') {
      // A named customer fee: added only when its condition holds, taxed by its own rule.
      feeName = String(pick('feeName') || '').trim().toUpperCase().replace(/[^A-Z0-9_]+/g, '_');
      if (!feeName) throw new BadRequestException('A fee needs an internal name (feeName), e.g. EMERGENCY');
      if (!String(pick('feeDisplayName') || '').trim()) throw new BadRequestException('A fee needs the name customers see (feeDisplayName)');
      const cond = pick('feeCondition') || 'ALWAYS';
      if (!['ALWAYS', 'NIGHT', 'EMERGENCY'].includes(cond)) throw new BadRequestException('feeCondition must be ALWAYS, NIGHT or EMERGENCY');
      if (!['ALL', 'IN_HOUSE', 'MARKETPLACE'].includes(pick('feeAppliesTo') || 'ALL')) throw new BadRequestException('feeAppliesTo must be ALL, IN_HOUSE or MARKETPLACE');
      if (!['REMONT', 'PARTNER'].includes(pick('feeBeneficiary') || 'REMONT')) throw new BadRequestException('feeBeneficiary must be REMONT or PARTNER');
      if (cond === 'NIGHT') {
        const okHour = (h: any) => h !== null && h !== undefined && h !== '' && Number.isInteger(Number(h)) && Number(h) >= 0 && Number(h) <= 23;
        if (!okHour(pick('nightStartHour')) || !okHour(pick('nightEndHour')) || Number(pick('nightStartHour')) === Number(pick('nightEndHour'))) {
          throw new BadRequestException('A night fee needs nightStartHour and nightEndHour (0–23, IST), e.g. 21 and 6');
        }
      }
      if (pick('feeSac') && !/^\d{4,8}$/.test(String(pick('feeSac')))) throw new BadRequestException('feeSac must be a 4–8 digit SAC');
      data.feeName = feeName;
      data.feeCondition = cond;
      for (const k of ['nightStartHour', 'nightEndHour']) if (data[k] !== undefined) data[k] = data[k] === '' || data[k] === null ? null : Number(data[k]);
      if (data.feeSac === '') data.feeSac = null;
    }
    if (ruleType !== 'COMMISSION') {
      // Minimum charge: an admin-approved flat ₹ amount. Cancellation penalty: flat ₹, or a
      // percentage of the service amount with an optional minimum. ₹0 allowed (= no penalty).
      // Never stacked — and no two active rules may cover the same target, city and dates.
      const allowed = ruleType === 'CANCELLATION_CHARGE' || ruleType === 'ADDITIONAL_FEE' ? ['FLAT', 'PERCENTAGE'] : ['FLAT'];
      if (!allowed.includes(commissionType)) {
        throw new BadRequestException(ruleType === 'CANCELLATION_CHARGE' || ruleType === 'ADDITIONAL_FEE'
          ? `${ruleType === 'ADDITIONAL_FEE' ? 'A fee' : 'A cancellation penalty'} must be a flat ₹ amount or a percentage of the service amount`
          : `${ruleType} rules must be a flat ₹ amount (commissionType FLAT)`);
      }
      if (pick('stackable')) throw new BadRequestException(`${ruleType} rules cannot be stackable`);
      if (pick('isActive') !== false) {
        const others = await this.prisma.commissionRule.findMany({
          where: {
            ruleType, isActive: true, scope,
            categoryId: scope === 'CATEGORY' ? pick('categoryId') : undefined,
            serviceId: scope === 'SERVICE' ? pick('serviceId') : undefined,
            cityId: pick('cityId') || null,
            ...(ruleType === 'ADDITIONAL_FEE' ? { feeName } : {}), // several differently named fees may coexist
            ...(existing ? { id: { not: existing.id } } : {}),
          },
        });
        const overlaps = others.some((o: any) => {
          const aFrom = validFrom ? +validFrom : -Infinity, aTo = validTo ? +validTo : Infinity;
          const bFrom = o.validFrom ? +new Date(o.validFrom) : -Infinity, bTo = o.validTo ? +new Date(o.validTo) : Infinity;
          return aFrom < bTo && bFrom < aTo;
        });
        if (overlaps) throw new BadRequestException(`Another active ${ruleType === 'ADDITIONAL_FEE' ? `"${feeName}" fee` : ruleType} rule already covers this ${scope === 'CATEGORY' ? 'category' : 'service'}, city and dates — end or deactivate it first`);
      }
    }
    if (data.priority !== undefined) data.priority = Number(data.priority);
    if (data.value !== undefined) data.value = value;
    if (data.validFrom !== undefined) data.validFrom = validFrom;
    if (data.validTo !== undefined) data.validTo = validTo;
    if (data.cityId === '') data.cityId = null;
    if (data.minimumAmount !== undefined) data.minimumAmount = hasMinimum ? Number(minimumAmount) : null;
    // switching a cancellation rule to FLAT clears any stale minimum
    if (existing && commissionType !== 'PERCENTAGE' && existing.minimumAmount != null && data.minimumAmount === undefined) data.minimumAmount = null;
    return data;
  }

  async createCommissionRule(input: any, actorId?: string) {
    const data = await this.validateCommissionRuleInput(input);
    const created = await this.prisma.commissionRule.create({ data });
    if (actorId) await logAudit(this.prisma, { actorId, actorRole: UserRole.ADMIN, action: 'COMMISSION_RULE_CREATED', targetType: 'CommissionRule', targetId: created.id, metadata: { after: created } });
    return created;
  }

  async updateCommissionRule(id: string, input: any, actorId?: string) {
    const existing = await this.prisma.commissionRule.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Commission rule not found');
    const data = await this.validateCommissionRuleInput(input, existing);
    const updated = await this.prisma.commissionRule.update({ where: { id }, data });
    if (actorId) await logAudit(this.prisma, { actorId, actorRole: UserRole.ADMIN, action: 'COMMISSION_RULE_UPDATED', targetType: 'CommissionRule', targetId: id, metadata: { before: existing, after: updated } });
    return updated;
  }

  async deleteCommissionRule(id: string, actorId?: string) {
    const existing = await this.prisma.commissionRule.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Commission rule not found');
    const deleted = await this.prisma.commissionRule.delete({ where: { id } });
    if (actorId) await logAudit(this.prisma, { actorId, actorRole: UserRole.ADMIN, action: 'COMMISSION_RULE_DELETED', targetType: 'CommissionRule', targetId: id, metadata: { before: existing } });
    return deleted;
  }

  // Admin preview: "This service, this city -> commission = ₹X (rule: ...)" — reuses
  // the exact same resolveCommission() every real order goes through.
  async previewCommission(serviceId: string, cityName?: string, amount?: number, ruleType: string = 'COMMISSION') {
    const svc = await this.prisma.service.findUnique({ where: { id: serviceId } });
    if (!svc) throw new NotFoundException('Service not found');
    let cityId: string | null = null;
    if (cityName) {
      const city = await this.cities.getByName(cityName);
      cityId = city?.id || null;
    }
    const testAmount = amount ?? Number(svc.basePrice);
    const type = COMMISSION_RULE_TYPES.includes(ruleType as any) ? (ruleType as ServiceRuleTypeValue) : 'COMMISSION';
    const result = await resolveServiceRule(this.prisma, type, { serviceId, categoryId: svc.categoryId, cityId, amount: testAmount });
    return { serviceName: svc.name, amount: testAmount, ruleType: type, ...result };
  }

  // ─── Product Fee Rules (Phase 7) ──────────────────────────────────────
  // CRUD for ProductFeeRule; mirrors the CommissionRule CRUD above exactly. Actual
  // resolution lives in resolveProductFee() (common/index.ts), shared with the
  // PRODUCT-order checkout path (MasterOrdersService.checkout()) so admin edits here take
  // effect on the NEXT order without touching past orders (which keep their snapshotted
  // productFeeBreakdown — see Order in schema.prisma).

  async listProductFeeRules(feeType?: string, scope?: string, productCategoryId?: string, productId?: string) {
    return this.prisma.productFeeRule.findMany({
      where: {
        ...(feeType ? { feeType: feeType as any } : {}),
        ...(scope ? { scope: scope as any } : {}),
        ...(productCategoryId ? { productCategoryId } : {}),
        ...(productId ? { productId } : {}),
      },
      include: {
        productCategory: { select: { name: true } },
        product: { select: { name: true } },
      },
      orderBy: [{ feeType: 'asc' }, { scope: 'asc' }, { priority: 'desc' }],
    });
  }

  async createProductFeeRule(data: any) {
    if (data.scope === 'PRODUCT_CATEGORY' && !data.productCategoryId) throw new BadRequestException('productCategoryId is required for a PRODUCT_CATEGORY-scoped rule');
    if (data.scope === 'PRODUCT' && !data.productId) throw new BadRequestException('productId is required for a PRODUCT-scoped rule');
    return this.prisma.productFeeRule.create({ data });
  }

  async updateProductFeeRule(id: string, data: any) {
    const existing = await this.prisma.productFeeRule.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Product fee rule not found');
    return this.prisma.productFeeRule.update({ where: { id }, data });
  }

  async deleteProductFeeRule(id: string) {
    return this.prisma.productFeeRule.delete({ where: { id } });
  }

  // Admin preview: "This product, this fee type -> fee = ₹X (rule: ...)" — reuses the
  // exact same resolveProductFee() every real product order goes through.
  async previewProductFee(feeType: string, productId: string, amount?: number) {
    const p = await this.prisma.product.findUnique({ where: { id: productId } });
    if (!p) throw new NotFoundException('Product not found');
    const testAmount = amount ?? Number(p.price);
    const result = await resolveProductFee(this.prisma, { feeType: feeType as any, productId, productCategoryId: p.categoryId, amount: testAmount });
    return { productName: p.name, amount: testAmount, ...result };
  }

  // ─── Product Fee Rule — Bulk Upload (Phase 8) ──────────────────────────
  // Never PATCHes an existing ProductFeeRule — only ever CREATEs new rows, so a bulk
  // import can never rewrite a rule a settled order's productFeeBreakdown snapshot
  // already referenced by id/label. "Changing" a rule via bulk means uploading a new row
  // with a later validFrom (and higher priority to fully supersede) — the old row is left
  // untouched. The three optional productGst* columns are the one deliberate exception:
  // they UPDATE the resolved Product row directly, since they're live, already-editable
  // master data (same fields the single-product edit form already writes), not a
  // historical settlement record.
  private readonly FEE_TYPES = ['COMMISSION', 'MARKETING', 'GATEWAY', 'OTHER'];
  private readonly FEE_SCOPES = ['PRODUCT_CATEGORY', 'PRODUCT'];
  private readonly COMMISSION_TYPES = ['PERCENTAGE', 'FLAT', 'SLAB'];

  private parseBool(v: any, fallback: boolean): boolean {
    if (v === undefined || v === null || v === '') return fallback;
    const s = String(v).trim().toUpperCase();
    return s === 'TRUE' || s === '1' || s === 'YES';
  }

  // Shared by both /validate and /confirm — the confirm endpoint re-runs this from scratch
  // against the current DB state rather than trusting whatever the client last saw, since
  // this is a money-affecting operation (product/category could have been deleted, or a
  // conflicting rule added, in the seconds between preview and confirm).
  private async validateProductFeeRuleRows(rows: any[], client: any = this.prisma) {
    if (rows.length > 5000) throw new BadRequestException('File has too many rows (max 5,000 per upload) — split it into smaller batches');

    const categories = await client.productCategory.findMany({ select: { id: true, key: true } });
    const categoryByKey = new Map(categories.map((c: any) => [c.key.toUpperCase(), c.id]));
    const productIds = [...new Set(rows.map((r) => (r.productId || '').trim()).filter(Boolean))];
    const productSkus = [...new Set(rows.map((r) => (r.productSku || '').trim()).filter(Boolean))];
    const productsById = new Map((await client.product.findMany({ where: { id: { in: productIds } }, select: { id: true, categoryId: true } })).map((p: any) => [p.id, p]));
    const productsBySku = new Map((await client.product.findMany({ where: { sku: { in: productSkus } }, select: { id: true, sku: true, categoryId: true } })).map((p: any) => [p.sku, p]));

    // Phase 8 (H-03) — validates productGstOverridePercent against the rates the business
    // has actually configured (TaxConfig, appliesTo: PRODUCT) rather than accepting any
    // arbitrary 0-100 number — catches a fat-fingered "19" or "1800" instead of "18" before
    // it's written to a live Product row. Uses TaxConfig as the existing source of truth
    // rather than a hardcoded statutory slab list; skipped entirely if nothing is configured
    // yet, so this can never lock out a fresh install.
    const configuredProductRates = new Set(
      (await client.taxConfig.findMany({ where: { appliesTo: { has: 'PRODUCT' }, isActive: true }, select: { rate: true } }))
        .map((t: any) => Number(t.rate)),
    );

    const seenInFile = new Set<string>();
    // Phase 8 (M-02) — detects the SAME productId getting conflicting productGstUpdate
    // values across different rows in one batch (e.g. a COMMISSION row and a MARKETING row
    // for the same product each also setting a different productGstOverridePercent) — the
    // duplicate-within-file check above only compares feeType+scope+target+dates, which
    // does NOT catch this, since the GST update is independent of feeType. Without this,
    // confirmProductFeeRuleBulkImport() would silently let the last row win.
    const productGstUpdatesSeen = new Map<string, { gstInclusive?: boolean | null; gstOverridePercent?: number; hsnSac?: string; row: number }>();
    const validRows: any[] = [];
    const invalidRows: { row: number; errors: string[] }[] = [];
    const warnings: { row: number; warning: string }[] = [];

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const rowNum = i + 2; // header is row 1, so the first data row is row 2 — matches what the admin sees in the spreadsheet
      const errors: string[] = [];

      const feeType = String(r.feeType || '').trim().toUpperCase();
      if (!this.FEE_TYPES.includes(feeType)) errors.push(`feeType must be one of ${this.FEE_TYPES.join(', ')}`);
      const scope = String(r.scope || '').trim().toUpperCase();
      if (!this.FEE_SCOPES.includes(scope)) errors.push(`scope must be one of ${this.FEE_SCOPES.join(', ')}`);
      const commissionType = String(r.commissionType || '').trim().toUpperCase();
      if (!this.COMMISSION_TYPES.includes(commissionType)) errors.push(`commissionType must be one of ${this.COMMISSION_TYPES.join(', ')}`);

      let productCategoryId: string | null = null;
      let productId: string | null = null;
      let resolvedCategoryId: string | null = null; // the product's OWN category, for productGst* target resolution regardless of scope
      const categoryKey = String(r.categoryKey || '').trim().toUpperCase();
      const productSku = String(r.productSku || '').trim();
      const rawProductId = String(r.productId || '').trim();
      if (scope === 'PRODUCT_CATEGORY') {
        if (productSku || rawProductId) errors.push('a PRODUCT_CATEGORY-scoped row must not also set productSku/productId');
        if (!categoryKey) errors.push('categoryKey is required for a PRODUCT_CATEGORY-scoped row');
        else if (!categoryByKey.has(categoryKey)) errors.push(`categoryKey "${categoryKey}" not found`);
        else productCategoryId = categoryByKey.get(categoryKey) as string;
      } else if (scope === 'PRODUCT') {
        if (categoryKey) errors.push('a PRODUCT-scoped row must not also set categoryKey');
        if (!productSku && !rawProductId) errors.push('productSku or productId is required for a PRODUCT-scoped row');
        else if (productSku && rawProductId) errors.push('set only one of productSku or productId, not both');
        else {
          const p = productSku ? productsBySku.get(productSku) : productsById.get(rawProductId);
          if (!p) errors.push(`product "${productSku || rawProductId}" not found`);
          else { productId = (p as any).id; resolvedCategoryId = (p as any).categoryId; }
        }
      }

      const value = r.value !== undefined && r.value !== '' ? Number(r.value) : (commissionType === 'SLAB' ? 0 : NaN);
      if (Number.isNaN(value) || value < 0) errors.push('value must be a non-negative number');
      else if (commissionType === 'PERCENTAGE' && value > 100) errors.push('value must be <= 100 for a PERCENTAGE rule');
      let slabJson: any = null;
      if (commissionType === 'SLAB') {
        if (!r.slabJson) errors.push('slabJson is required when commissionType=SLAB');
        else { try { slabJson = JSON.parse(r.slabJson); if (!Array.isArray(slabJson)) throw new Error('not an array'); } catch { errors.push('slabJson is not valid JSON (expected an array of {min,max,type,value})'); } }
      }

      const priority = r.priority !== undefined && r.priority !== '' ? parseInt(r.priority, 10) : 0;
      if (Number.isNaN(priority) || priority < 0) errors.push('priority must be a non-negative integer');
      const stackable = this.parseBool(r.stackable, false);
      const isActive = this.parseBool(r.isActive, true);

      let validFrom: Date | null = null, validTo: Date | null = null;
      if (r.validFrom) { validFrom = new Date(r.validFrom); if (Number.isNaN(validFrom.getTime())) errors.push('validFrom is not a valid date'); }
      if (r.validTo) { validTo = new Date(r.validTo); if (Number.isNaN(validTo.getTime())) errors.push('validTo is not a valid date'); }
      if (validFrom && validTo && validFrom.getTime() >= validTo.getTime()) errors.push('validTo must be after validFrom');

      let productGstInclusive: boolean | null | undefined;
      if (r.productGstInclusive) {
        const v = String(r.productGstInclusive).trim().toUpperCase();
        if (v === 'INCLUSIVE') productGstInclusive = true;
        else if (v === 'EXCLUSIVE') productGstInclusive = false;
        else errors.push('productGstInclusive must be INCLUSIVE, EXCLUSIVE, or blank');
      }
      let productGstOverridePercent: number | undefined;
      if (r.productGstOverridePercent !== undefined && r.productGstOverridePercent !== '') {
        productGstOverridePercent = Number(r.productGstOverridePercent);
        if (Number.isNaN(productGstOverridePercent) || productGstOverridePercent < 0 || productGstOverridePercent > 100) errors.push('productGstOverridePercent must be a number between 0 and 100');
        // H-03 — reject a rate that doesn't match any currently-configured PRODUCT TaxConfig
        // rate (when at least one is configured at all).
        else if (configuredProductRates.size > 0 && !configuredProductRates.has(productGstOverridePercent)) {
          errors.push(`productGstOverridePercent ${productGstOverridePercent} does not match any configured GST rate (${[...configuredProductRates].sort((a: number, b: number) => a - b).join(', ')}) — check the Taxes screen or fix this value`);
        }
      }
      if ((productGstInclusive !== undefined || productGstOverridePercent !== undefined || r.productHsnSac) && scope !== 'PRODUCT') {
        errors.push('productGstInclusive/productGstOverridePercent/productHsnSac can only be set on a PRODUCT-scoped row');
      }

      // Duplicate-within-file — same target+feeType+dates appearing twice.
      const targetKey = `${feeType}|${scope}|${productCategoryId || productId}|${r.validFrom || ''}|${r.validTo || ''}`;
      if (!errors.length) {
        if (seenInFile.has(targetKey)) errors.push(`duplicate of an earlier row in this file (same feeType/scope/target/dates)`);
        else seenInFile.add(targetKey);
      }

      // M-02 — conflicting productGstUpdate for the same product across different rows.
      if (!errors.length && productId && (productGstInclusive !== undefined || productGstOverridePercent !== undefined || r.productHsnSac)) {
        const thisUpdate = { gstInclusive: productGstInclusive, gstOverridePercent: productGstOverridePercent, hsnSac: r.productHsnSac || undefined };
        const prior = productGstUpdatesSeen.get(productId);
        if (prior) {
          const conflicts = prior.gstInclusive !== thisUpdate.gstInclusive || prior.gstOverridePercent !== thisUpdate.gstOverridePercent || prior.hsnSac !== thisUpdate.hsnSac;
          if (conflicts) errors.push(`conflicting GST update for the same product as row ${prior.row} (same productId, different gstInclusive/gstOverridePercent/hsnSac) — fix one of the two rows`);
        } else {
          productGstUpdatesSeen.set(productId, { ...thisUpdate, row: rowNum });
        }
      }

      // M-03 — a backdated validFrom is allowed (legitimate historical correction is not
      // blocked) but always surfaced, since a fee rule silently taking effect in the past
      // can otherwise look like an unexplained retroactive change to someone reviewing it
      // later. Historical settled orders are never rewritten regardless (see
      // ProductFeeRule's own effective-dating comment) — this is a warning, not a rejection.
      if (!errors.length && validFrom && validFrom.getTime() < Date.now()) {
        warnings.push({ row: rowNum, warning: `validFrom (${validFrom.toISOString().slice(0, 10)}) is in the past — this rule will apply retroactively to any future calculation that reads it, though already-settled orders are never rewritten` });
      }

      if (errors.length) { invalidRows.push({ row: rowNum, errors }); continue; }

      // Non-blocking overlap warning against existing active rules for the same target —
      // legitimate via priority/stackable, but always surfaced so an accidental overlap is
      // caught before import, not silently changing checkout math after the fact.
      const existing = await client.productFeeRule.findMany({
        where: { feeType, scope, isActive: true, ...(productCategoryId ? { productCategoryId } : { productId }) },
        select: { id: true, validFrom: true, validTo: true },
      });
      const overlaps = existing.some((e: any) => {
        const eFrom = e.validFrom ? new Date(e.validFrom).getTime() : -Infinity;
        const eTo = e.validTo ? new Date(e.validTo).getTime() : Infinity;
        const nFrom = validFrom ? validFrom.getTime() : -Infinity;
        const nTo = validTo ? validTo.getTime() : Infinity;
        return nFrom < eTo && eFrom < nTo;
      });
      if (overlaps) warnings.push({ row: rowNum, warning: 'overlaps an existing active rule for the same target — will stack/compete by priority, not replace it' });

      validRows.push({
        row: rowNum,
        data: { feeType, scope, productCategoryId, productId, commissionType, value, slabJson, priority, stackable, isActive, validFrom, validTo },
        productGstUpdate: (productGstInclusive !== undefined || productGstOverridePercent !== undefined || r.productHsnSac)
          ? { productId, gstInclusive: productGstInclusive, gstOverridePercent: productGstOverridePercent, hsnSac: r.productHsnSac || undefined }
          : null,
      });
    }

    return { validRows, invalidRows, warnings };
  }

  async validateProductFeeRuleBulkImport(rows: any[]) {
    const { validRows, invalidRows, warnings } = await this.validateProductFeeRuleRows(rows);
    return {
      totalRows: rows.length, validCount: validRows.length, invalidCount: invalidRows.length,
      validRows: validRows.map((v) => ({ row: v.row, data: v.data })), invalidRows, warnings,
    };
  }

  // Phase 8 (H-02) — actorId/actorRole are now required (previously this method had no
  // caller identity at all) so the audit entry below can actually attribute the import to
  // someone; reuses the existing generic AuditLog/logAudit() mechanism rather than a
  // second audit system.
  async confirmProductFeeRuleBulkImport(rows: any[], actorId: string, actorRole: UserRole) {
    const result = await this.prisma.$transaction(async (tx) => {
      const { validRows, invalidRows } = await this.validateProductFeeRuleRows(rows, tx);
      let productsUpdated = 0;
      for (const v of validRows) {
        await tx.productFeeRule.create({ data: v.data });
        if (v.productGstUpdate) {
          const { productId, ...fields } = v.productGstUpdate;
          const data: any = {};
          if (fields.gstInclusive !== undefined) data.gstInclusive = fields.gstInclusive;
          if (fields.gstOverridePercent !== undefined) data.gstOverridePercent = fields.gstOverridePercent;
          if (fields.hsnSac !== undefined) data.hsnSac = fields.hsnSac;
          if (Object.keys(data).length) { await tx.product.update({ where: { id: productId }, data }); productsUpdated++; }
        }
      }
      return { rulesCreated: validRows.length, productsUpdated, skipped: invalidRows };
    });
    await logAudit(this.prisma, {
      actorId, actorRole, action: 'PRODUCT_FEE_RULE_BULK_IMPORT', targetType: 'ProductFeeRule',
      metadata: { totalRows: rows.length, successRows: result.rulesCreated, rejectedRows: result.skipped.length, productsUpdated: result.productsUpdated },
    }).catch(() => {}); // best-effort — never blocks a completed import
    return result;
  }

  // ─── Product Vendor Earnings / Payouts (Phase 7) ──────────────────────
  // Mirrors the ServiceVendor earnings/settlement admin surface (vendorEarningsSummary /
  // SettlementsService.record(), further below) — deliberately a separate, additive path
  // rather than touching that ServiceVendor-only code.

  async listProductVendorEarnings(q?: string) {
    return this.prisma.productVendor.findMany({
      where: q ? { businessName: { contains: q, mode: 'insensitive' } } : {},
      select: {
        id: true, businessName: true, ownerName: true, totalEarnings: true, pendingPayout: true,
        bankAccountHolder: true, bankName: true, bankAccountNumber: true, bankIfsc: true, upiId: true,
      },
      orderBy: { totalEarnings: 'desc' },
      take: 200,
    });
  }

  async productVendorLedger(vendorId: string, limit = 100) {
    return this.prisma.productVendorLedgerEntry.findMany({ where: { vendorId }, orderBy: { createdAt: 'desc' }, take: limit });
  }

  // Race/idempotency fix: the balance check used to read ProductVendor.pendingPayout via a
  // plain findUnique BEFORE the transaction that actually debits it — two concurrent payout
  // requests for the same vendor could both pass that stale check and both debit, paying out
  // more than was owed. The check now happens inside the same row-locked transaction as the
  // debit (same FOR UPDATE idiom ProductLedgerService.postEntry()/WithdrawalService.request()
  // already use), so a second concurrent request always sees the first's already-committed
  // decrement. `referenceNumber` doubles as an idempotent financial reference when supplied:
  // a retried call with the same (vendorId, referenceNumber) returns the original settlement
  // instead of creating a second payout for the same reference.
  async recordProductVendorPayout(adminId: string, vendorId: string, amount: number, mode: any, referenceNumber?: string, notes?: string) {
    if (!amount || amount <= 0) throw new BadRequestException('Enter a valid payout amount');
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "ProductVendor" WHERE id = ${vendorId} FOR UPDATE`;
      const vendor = await tx.productVendor.findUnique({ where: { id: vendorId } });
      if (!vendor) throw new NotFoundException('Seller not found');

      if (referenceNumber) {
        const existing = await tx.productVendorSettlement.findFirst({ where: { vendorId, referenceNumber } });
        if (existing) return existing;
      }
      if (amount > Number(vendor.pendingPayout)) throw new BadRequestException(`Amount exceeds pending payout (₹${vendor.pendingPayout} available)`);

      const settlement = await tx.productVendorSettlement.create({ data: { vendorId, amount, mode, referenceNumber, notes, paidBy: adminId } });
      await this.productLedger.postEntry(tx, vendorId, 'PAYOUT', -amount, { settlementId: settlement.id, notes });
      await tx.productVendor.update({ where: { id: vendorId }, data: { pendingPayout: { decrement: amount } } });
      return settlement;
    });
  }

  // ─── Site Settings ───────────────────────────────────────────────────

  // Integration credentials are never listed or changed here — only on Integrations (Super Admin).
  async getSettings(group?: string) {
    const rows = await this.prisma.siteSetting.findMany({ where: group ? { group } : {} });
    return rows.filter((r) => !(isSecretSettingKey(r.key) && INTEGRATION_GROUPS.includes(r.group)));
  }

  async upsertSetting(key: string, value: string, label?: string, group?: string) {
    const existing = await this.prisma.siteSetting.findUnique({ where: { key } });
    const targetGroup = existing?.group ?? group ?? 'general';
    if (isSecretSettingKey(key) && INTEGRATION_GROUPS.includes(targetGroup)) {
      throw new ForbiddenException('Integration keys are managed on the Integrations page (Super Admin only)');
    }
    return this.prisma.siteSetting.upsert({
      where: { key },
      create: { key, value, label: label || key, group: group || 'general' },
      update: { value },
    });
  }

  // ─── Seed initial data ───────────────────────────────────────────────

  async seedData() {
    const results: string[] = [];

    // Cities
    const cities = [
      { name: 'Mumbai', state: 'Maharashtra', latitude: 19.0760, longitude: 72.8777, activeServiceKeys: ['AC_SERVICE','PLUMBING','ELECTRICAL','APPLIANCE','INTERIOR','RENOVATION','CONSTRUCTION','CLEANING'] },
      { name: 'Delhi NCR', state: 'Delhi', latitude: 28.6139, longitude: 77.2090, activeServiceKeys: ['AC_SERVICE','PLUMBING','ELECTRICAL','APPLIANCE','INTERIOR','RENOVATION','CONSTRUCTION','CLEANING'] },
      { name: 'Bangalore', state: 'Karnataka', latitude: 12.9716, longitude: 77.5946, activeServiceKeys: ['AC_SERVICE','PLUMBING','ELECTRICAL','APPLIANCE','INTERIOR','RENOVATION','CLEANING'] },
      { name: 'Hyderabad', state: 'Telangana', latitude: 17.3850, longitude: 78.4867, activeServiceKeys: ['AC_SERVICE','PLUMBING','ELECTRICAL','APPLIANCE','INTERIOR','CLEANING'] },
      { name: 'Pune', state: 'Maharashtra', latitude: 18.5204, longitude: 73.8567, activeServiceKeys: ['AC_SERVICE','PLUMBING','ELECTRICAL','APPLIANCE','RENOVATION','CLEANING'] },
      { name: 'Chennai', state: 'Tamil Nadu', latitude: 13.0827, longitude: 80.2707, activeServiceKeys: ['AC_SERVICE','PLUMBING','ELECTRICAL','APPLIANCE','CLEANING'] },
      { name: 'Kolkata', state: 'West Bengal', latitude: 22.5726, longitude: 88.3639, activeServiceKeys: ['AC_SERVICE','PLUMBING','ELECTRICAL','CLEANING'] },
      { name: 'Ahmedabad', state: 'Gujarat', latitude: 23.0225, longitude: 72.5714, activeServiceKeys: ['AC_SERVICE','PLUMBING','ELECTRICAL','APPLIANCE'] },
      { name: 'Jaipur', state: 'Rajasthan', latitude: 26.9124, longitude: 75.7873, activeServiceKeys: ['AC_SERVICE','PLUMBING','ELECTRICAL'] },
      { name: 'Lucknow', state: 'Uttar Pradesh', latitude: 26.8467, longitude: 80.9462, activeServiceKeys: ['AC_SERVICE','PLUMBING','ELECTRICAL'] },
      { name: 'Indore', state: 'Madhya Pradesh', latitude: 22.7196, longitude: 75.8577, activeServiceKeys: ['AC_SERVICE','PLUMBING','ELECTRICAL'] },
    ];
    for (const c of cities) {
      await this.prisma.city.upsert({ where: { name: c.name }, create: { ...c, pincodes: [] }, update: { activeServiceKeys: c.activeServiceKeys } });
    }
    results.push(`✓ ${cities.length} cities upserted`);

    // Service categories
    const categories = [
      { key: 'AC_SERVICE', name: 'AC Service & Repair', icon: '❄️', sortOrder: 1 },
      { key: 'PLUMBING', name: 'Plumbing', icon: '🚿', sortOrder: 2 },
      { key: 'ELECTRICAL', name: 'Electrical', icon: '💡', sortOrder: 3 },
      { key: 'APPLIANCE', name: 'Appliance Repair', icon: '📺', sortOrder: 4 },
      { key: 'CLEANING', name: 'Home Cleaning', icon: '🧹', sortOrder: 5 },
      { key: 'INTERIOR', name: 'Interior Design', icon: '🛋️', sortOrder: 6, isPremium: true },
      { key: 'RENOVATION', name: 'Renovation', icon: '🔨', sortOrder: 7, isPremium: true },
      { key: 'CONSTRUCTION', name: 'Construction', icon: '🏗️', sortOrder: 8, isPremium: true },
    ];
    const catMap: Record<string, string> = {};
    for (const cat of categories) {
      const c = await this.prisma.serviceCategory.upsert({ where: { key: cat.key }, create: { ...cat, isPremium: (cat as any).isPremium || false }, update: { name: cat.name, icon: cat.icon } });
      catMap[cat.key] = c.id;
    }
    results.push(`✓ ${categories.length} service categories upserted`);

    // Services
    const services = [
      { catKey: 'AC_SERVICE', name: 'AC Installation (1 Ton)', basePrice: 999, originalPrice: 1499, durationMinutes: 120, isPopular: true },
      { catKey: 'AC_SERVICE', name: 'AC Gas Refill', basePrice: 2199, originalPrice: 2999, durationMinutes: 60, isPopular: true },
      { catKey: 'AC_SERVICE', name: 'AC Deep Cleaning', basePrice: 599, originalPrice: 899, durationMinutes: 90 },
      { catKey: 'AC_SERVICE', name: 'AC Repair & Diagnosis', basePrice: 399, originalPrice: 599, durationMinutes: 60, isPopular: true },
      { catKey: 'PLUMBING', name: 'Tap & Leak Repair', basePrice: 199, originalPrice: 399, durationMinutes: 30, isPopular: true },
      { catKey: 'PLUMBING', name: 'Toilet Installation', basePrice: 1499, originalPrice: 1999, durationMinutes: 120 },
      { catKey: 'PLUMBING', name: 'Pipe Replacement', basePrice: 499, originalPrice: 799, durationMinutes: 60 },
      { catKey: 'PLUMBING', name: 'Bathroom Renovation', basePrice: 65000, originalPrice: 85000, durationMinutes: 4320, isPremium: true },
      { catKey: 'ELECTRICAL', name: 'Switch & Socket Repair', basePrice: 199, originalPrice: 299, durationMinutes: 30, isPopular: true },
      { catKey: 'ELECTRICAL', name: 'Light / Fan Installation', basePrice: 299, originalPrice: 399, durationMinutes: 45 },
      { catKey: 'ELECTRICAL', name: 'Wiring & Conduit Work', basePrice: 499, originalPrice: 699, durationMinutes: 120 },
      { catKey: 'ELECTRICAL', name: 'Smart Home Setup', basePrice: 4999, originalPrice: 6999, durationMinutes: 240, isPremium: true },
      { catKey: 'APPLIANCE', name: 'TV Repair', basePrice: 399, originalPrice: 599, durationMinutes: 60, isPopular: true },
      { catKey: 'APPLIANCE', name: 'Refrigerator Repair', basePrice: 499, originalPrice: 799, durationMinutes: 90, isPopular: true },
      { catKey: 'APPLIANCE', name: 'Washing Machine Repair', basePrice: 399, originalPrice: 599, durationMinutes: 60 },
      { catKey: 'APPLIANCE', name: 'Microwave / Oven Repair', basePrice: 399, originalPrice: 599, durationMinutes: 60 },
      { catKey: 'CLEANING', name: 'Full Home Deep Cleaning', basePrice: 1499, originalPrice: 2499, durationMinutes: 240, isPopular: true },
      { catKey: 'CLEANING', name: 'Sofa & Carpet Shampooing', basePrice: 599, originalPrice: 899, durationMinutes: 120 },
      { catKey: 'CLEANING', name: 'Pest Control', basePrice: 799, originalPrice: 1299, durationMinutes: 120, isPopular: true },
      { catKey: 'CLEANING', name: 'Glass & Facade Cleaning', basePrice: 999, originalPrice: 1599, durationMinutes: 180 },
      { catKey: 'INTERIOR', name: 'Full Home Interior Design', basePrice: 200000, originalPrice: 300000, durationMinutes: 43200, isPremium: true },
      { catKey: 'INTERIOR', name: 'Bedroom Makeover', basePrice: 85000, originalPrice: 120000, durationMinutes: 20160, isPremium: true },
      { catKey: 'RENOVATION', name: 'Modular Kitchen', basePrice: 120000, originalPrice: 150000, durationMinutes: 20160, isPremium: true },
      { catKey: 'RENOVATION', name: 'Full Home Renovation', basePrice: 400000, originalPrice: 600000, durationMinutes: 60480, isPremium: true },
      { catKey: 'CONSTRUCTION', name: 'New Build Construction', basePrice: 150000, originalPrice: 200000, durationMinutes: 259200, isPremium: true },
      { catKey: 'CONSTRUCTION', name: 'Free Site Visit & Quote', basePrice: 0, originalPrice: 2000, durationMinutes: 60 },
    ];
    let svcCount = 0;
    for (const s of services) {
      const catId = catMap[s.catKey];
      if (!catId) continue;
      const slug = slugify(s.name) + '-' + catId.slice(-6);
      await this.prisma.service.upsert({
        where: { slug },
        create: { categoryId: catId, name: s.name, slug, basePrice: s.basePrice, originalPrice: s.originalPrice, durationMinutes: s.durationMinutes, isPopular: s.isPopular || false, isPremium: s.isPremium || false, requiredSkills: [s.catKey] },
        update: { basePrice: s.basePrice, originalPrice: s.originalPrice },
      });
      svcCount++;
    }
    results.push(`✓ ${svcCount} services upserted`);

    // Product categories
    const prodCats = [
      { key: 'AC_PRODUCTS', name: 'AC & Cooling', icon: '❄️' },
      { key: 'ELECTRICAL_PRODUCTS', name: 'Electrical & Lighting', icon: '💡' },
      { key: 'PLUMBING_PRODUCTS', name: 'Plumbing & Bath', icon: '🚿' },
      { key: 'APPLIANCES', name: 'Appliances', icon: '📺' },
      { key: 'FURNITURE', name: 'Furniture & Interior', icon: '🛋️' },
      { key: 'CLEANING_SUPPLIES', name: 'Cleaning Supplies', icon: '🧹' },
      { key: 'CONSTRUCTION_MATERIALS', name: 'Construction Materials', icon: '🏗️' },
    ];
    for (const pc of prodCats) {
      await this.prisma.productCategory.upsert({ where: { key: pc.key }, create: pc, update: { name: pc.name } });
    }
    results.push(`✓ ${prodCats.length} product categories upserted`);

    // Default banners
    const banners = [
      { title: "India's Smartest Home Service Platform", subtitle: "Tell our AI what's wrong — we auto-match the best vendor near you", ctaText: "Try AI Chat Booking", ctaUrl: "#ai-chat", tag: "AI-Powered", sortOrder: 1 },
      { title: "AC Service Starting ₹399", subtitle: "Expert AC technicians at your doorstep in 60 minutes", ctaText: "Book Now", ctaUrl: "#ac", tag: "Summer Offer", sortOrder: 2 },
      { title: "AMC Plans — Unlimited Service Calls", subtitle: "One annual plan. Unlimited repairs. Full home coverage.", ctaText: "View AMC Plans", ctaUrl: "#amc", tag: "New Launch", sortOrder: 3 },
    ];
    for (const b of banners) {
      const existing = await this.prisma.homeBanner.findFirst({ where: { title: b.title } });
      if (!existing) await this.prisma.homeBanner.create({ data: { ...b, cityFilter: [] } });
    }
    results.push(`✓ Default banners created`);

    // Default settings
    const settings = [
      { key: 'site_name', value: 'Remont', label: 'Site / Brand Name', group: 'general' },
      { key: 'site_tagline', value: 'India', label: 'Site Tagline (shown beside logo)', group: 'general' },
      { key: 'site_description', value: "India's AI-powered multi-service marketplace. Handyman, interior, construction, AMC — booked via app, web, WhatsApp, AI chat, or call.", label: 'Site Description (footer)', group: 'general' },
      { key: 'logo_url', value: '', label: 'Logo Image URL (leave blank to use default icon)', group: 'general' },
      { key: 'support_phone', value: '+91 98765 43210', label: 'Support Phone', group: 'contact' },
      { key: 'support_email', value: 'support@remontindia.com', label: 'Support Email', group: 'contact' },
      { key: 'support_label', value: '24/7 AI Chat Support', label: 'Support Hours Label', group: 'contact' },
      { key: 'whatsapp_number', value: '+919876543210', label: 'WhatsApp Number', group: 'contact' },
      { key: 'social_linkedin', value: '', label: 'LinkedIn URL', group: 'social' },
      { key: 'social_instagram', value: '', label: 'Instagram URL', group: 'social' },
      { key: 'social_twitter', value: '', label: 'Twitter / X URL', group: 'social' },
      { key: 'social_youtube', value: '', label: 'YouTube URL', group: 'social' },
      { key: 'social_facebook', value: '', label: 'Facebook URL', group: 'social' },
      { key: 'total_cities', value: '32', label: 'Total Cities (shown on homepage)', group: 'stats' },
      { key: 'total_reviews', value: '50000', label: 'Total Reviews (shown on homepage)', group: 'stats' },
      { key: 'total_vendors', value: '5000', label: 'Total Vendors (shown on homepage)', group: 'stats' },
      { key: 'otp_regen_max_attempts', value: '0', label: 'Max "Request OTP Again" attempts per service (0 = unlimited)', group: 'operations' },
      { key: 'bundle_discount_percent', value: '10', label: 'Bundle Offer — discount % applied to the service when a product is in the same order', group: 'operations' },
      { key: 'arrival_verification_radius_m', value: '300', label: 'Partner arrival — max distance from the service address to count as verified (metres)', group: 'operations' },
      { key: 'arrival_max_gps_accuracy_m', value: '100', label: 'Partner arrival — worst acceptable GPS accuracy for verification (metres)', group: 'operations' },
      { key: 'arrival_max_fix_age_s', value: '120', label: 'Partner arrival — oldest acceptable location fix, as reported by the device (seconds)', group: 'operations' },
      { key: 'ai_web_search_cost', value: '15', label: 'Live Web Search — cost per product (₹)', group: 'ai' },
      { key: 'ai_image_search_cost', value: '10', label: 'Actual Image Search — cost per product (₹)', group: 'ai' },
      { key: 'ai_image_generation_cost', value: '20', label: 'AI Image Generation — cost per product (₹)', group: 'ai' },
      { key: 'delivery_local_radius_km', value: '50', label: 'Local delivery radius (km) — beyond this, standard/national delivery applies', group: 'delivery' },
      { key: 'delivery_instant_radius_km', value: '5', label: 'Instant delivery max radius (km)', group: 'delivery' },
      { key: 'delivery_sameday_radius_km', value: '15', label: 'Same-Day delivery max radius (km)', group: 'delivery' },
      { key: 'delivery_instant_cutoff_hour', value: '20', label: 'Instant delivery cutoff hour (24h, e.g. 20 = 8 PM)', group: 'delivery' },
      { key: 'delivery_sameday_cutoff_hour', value: '16', label: 'Same-Day delivery cutoff hour (24h, e.g. 16 = 4 PM)', group: 'delivery' },
      { key: 'delivery_max_weight_kg_fast', value: '10', label: 'Max product weight (kg) eligible for Instant/Same-Day', group: 'delivery' },
      { key: 'delivery_charge_instant', value: '79', label: 'Instant delivery charge (₹)', group: 'delivery' },
      { key: 'delivery_charge_sameday', value: '39', label: 'Same-Day delivery charge (₹)', group: 'delivery' },
      { key: 'delivery_charge_nextday', value: '19', label: 'Next-Day delivery charge (₹)', group: 'delivery' },
      { key: 'delivery_charge_standard', value: '0', label: 'Standard delivery charge (₹)', group: 'delivery' },
      { key: 'delivery_demo_pickup_minutes', value: '2', label: 'DEMO courier — minutes until Picked Up (simulated)', group: 'delivery' },
      { key: 'delivery_demo_transit_minutes', value: '5', label: 'DEMO courier — minutes until In Transit (simulated)', group: 'delivery' },
      { key: 'delivery_demo_delivered_minutes', value: '10', label: 'DEMO courier — minutes until Delivered (simulated)', group: 'delivery' },
    ];
    for (const s of settings) {
      await this.prisma.siteSetting.upsert({ where: { key: s.key }, create: s, update: {} });
    }
    results.push(`✓ Default settings upserted`);

    return { success: true, results };
  }

  // ─── Enhanced global stats ───────────────────────────────────────────
  async fullStats() {
    const base = await this.globalStats();
    const [
      totalReviews, avgRating,
      totalNewsletters, activeCoupons, totalBlogPosts, publishedBlogs,
      totalFaqs, activeFaqs, totalOrders, completedOrders, cancelledOrders, activeOrders,
      primeMembers, totalServices, inactiveServices,
    ] = await Promise.all([
      this.prisma.review.count(),
      this.prisma.review.aggregate({ _avg: { rating: true } }),
      this.prisma.newsletter.count({ where: { isActive: true } }).catch(() => 0),
      this.prisma.coupon.count({ where: { isActive: true } }),
      this.prisma.blogPost.count().catch(() => 0),
      this.prisma.blogPost.count({ where: { isPublished: true } }).catch(() => 0),
      this.prisma.faq.count().catch(() => 0),
      this.prisma.faq.count({ where: { isActive: true } }).catch(() => 0),
      this.prisma.order.count(),
      this.prisma.order.count({ where: { status: 'COMPLETED' } }),
      this.prisma.order.count({ where: { status: 'CANCELLED' } }),
      this.prisma.order.count({ where: { status: { in: ['CONFIRMED','VENDOR_ASSIGNED','VENDOR_EN_ROUTE','IN_PROGRESS'] } } }),
      this.prisma.userMembership.count({ where: { isActive: true } }),
      this.prisma.service.count({ where: { isActive: true } }),
      this.prisma.service.count({ where: { isActive: false } }),
    ]);
    return {
      ...base,
      reviews: { total: totalReviews, avgRating: avgRating._avg.rating || 0 },
      newsletters: { total: totalNewsletters },
      coupons: { active: activeCoupons },
      blogs: { total: totalBlogPosts, published: publishedBlogs },
      faqs: { total: totalFaqs, active: activeFaqs },
      orders: {
        ...base.orders,
        total: totalOrders, completed: completedOrders, cancelled: cancelledOrders, active: activeOrders,
      },
      members: { prime: primeMembers },
      services: { active: totalServices, inactive: inactiveServices },
    };
  }

  // ─── Newsletters ─────────────────────────────────────────────────────

  async listNewsletters(opts: { q?: string; limit?: number; offset?: number }) {
    return this.prisma.newsletter.findMany({
      where: opts.q ? { OR: [{ email: { contains: opts.q, mode: 'insensitive' } }, { name: { contains: opts.q, mode: 'insensitive' } }] } : {},
      orderBy: { createdAt: 'desc' },
      take: opts.limit || 100,
      skip: opts.offset || 0,
    }).catch(() => []);
  }

  async deleteNewsletter(id: string) {
    return this.prisma.newsletter.delete({ where: { id } }).catch(() => null);
  }

  async exportNewsletters() {
    const list = await this.prisma.newsletter.findMany({ where: { isActive: true }, select: { email: true, name: true, source: true, createdAt: true } }).catch(() => []);
    return list;
  }

  // ─── FAQs ─────────────────────────────────────────────────────────────

  async listFaqs(category?: string) {
    return this.prisma.faq.findMany({
      where: category ? { category } : {},
      orderBy: [{ category: 'asc' }, { sortOrder: 'asc' }],
    }).catch(() => []);
  }

  async createFaq(data: { question: string; answer: string; category?: string; sortOrder?: number }) {
    return this.prisma.faq.create({ data: { question: data.question, answer: data.answer, category: data.category || 'general', sortOrder: data.sortOrder || 0 } }).catch((e) => { throw e; });
  }

  async updateFaq(id: string, data: { question?: string; answer?: string; category?: string; sortOrder?: number; isActive?: boolean }) {
    return this.prisma.faq.update({ where: { id }, data }).catch((e) => { throw e; });
  }

  async deleteFaq(id: string) {
    return this.prisma.faq.delete({ where: { id } }).catch((e) => { throw e; });
  }

  // ─── Blog Posts ───────────────────────────────────────────────────────

  async listBlogs(opts: { published?: boolean; q?: string; limit?: number; offset?: number }) {
    return this.prisma.blogPost.findMany({
      where: {
        ...(opts.published !== undefined ? { isPublished: opts.published } : {}),
        ...(opts.q ? { OR: [{ title: { contains: opts.q, mode: 'insensitive' } }, { author: { contains: opts.q, mode: 'insensitive' } }] } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: opts.limit || 50,
      skip: opts.offset || 0,
    }).catch(() => []);
  }

  async createBlog(data: { title: string; content: string; summary?: string; imageUrl?: string; author?: string; tags?: string[]; isPublished?: boolean }) {
    assertNoNewInlineImages(data.imageUrl);
    const slug = slugify(data.title) + '-' + Date.now();
    const created = await this.prisma.blogPost.create({
      data: { ...data, slug, tags: data.tags || [], publishedAt: data.isPublished ? new Date() : null },
    });
    if (touchesAny(data, ['imageUrl'])) await this.linkMedia(MediaEntityType.BLOG, created.id, created.imageUrl);
    return created;
  }

  async updateBlog(id: string, data: any) {
    await this.guardInlineImages([data.imageUrl], () => this.prisma.blogPost.findUnique({ where: { id } }).then((b) => b?.imageUrl));
    if (data.isPublished && !data.publishedAt) data.publishedAt = new Date();
    const updated = await this.prisma.blogPost.update({ where: { id }, data });
    if (touchesAny(data, ['imageUrl'])) await this.linkMedia(MediaEntityType.BLOG, id, updated.imageUrl);
    return updated;
  }

  async deleteBlog(id: string) {
    return this.prisma.blogPost.delete({ where: { id } }).catch((e) => { throw e; });
  }

  // ─── Taxes ────────────────────────────────────────────────────────────
  // Phase 8 additions: gstApplicable/priceType/productCategoryId/validFrom/validTo — the
  // read side is buildTaxRateResolver() (common/index.ts). No @@unique enforces non-
  // overlap (effective-dating deliberately allows two rows for the same scope/HSN/
  // category across non-overlapping date windows); overlap is instead flagged here at
  // write time, via the same routine the ProductFeeRule bulk-import's conflict detection
  // above uses conceptually.

  async listTaxes() {
    return this.prisma.taxConfig.findMany({
      include: { productCategory: { select: { name: true } } },
      orderBy: { createdAt: 'asc' },
    }).catch(() => []);
  }

  private async assertNoTaxConfigOverlap(data: any, excludeId?: string) {
    if (!data.appliesTo?.length) return;
    const existing = await this.prisma.taxConfig.findMany({
      where: {
        isActive: true, type: data.type || 'GST', appliesTo: { hasSome: data.appliesTo },
        ...(data.hsnCode ? { hsnCode: data.hsnCode } : { productCategoryId: data.productCategoryId || null }),
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
      select: { id: true, validFrom: true, validTo: true },
    });
    const nFrom = data.validFrom ? new Date(data.validFrom).getTime() : -Infinity;
    const nTo = data.validTo ? new Date(data.validTo).getTime() : Infinity;
    const overlap = existing.find((e: any) => {
      const eFrom = e.validFrom ? new Date(e.validFrom).getTime() : -Infinity;
      const eTo = e.validTo ? new Date(e.validTo).getTime() : Infinity;
      return nFrom < eTo && eFrom < nTo;
    });
    if (overlap) throw new BadRequestException('This HSN/category already has an active GST rule whose effective dates overlap — adjust the dates or deactivate the existing rule first');
  }

  // Fields an admin may set on a tax rule. Approval fields are never taken from the request.
  private static readonly TAX_FIELDS = ['name', 'type', 'rate', 'hsnCode', 'appliesTo', 'isActive', 'gstApplicable', 'priceType', 'productCategoryId', 'validFrom', 'validTo'] as const;
  // Changing any of these changes what customers are charged → back to PENDING_CA until re-approved.
  private static readonly TAX_RATE_FIELDS = ['rate', 'hsnCode', 'appliesTo', 'gstApplicable', 'priceType', 'productCategoryId', 'validFrom', 'validTo', 'type'] as const;

  private pickTaxFields(data: any) {
    const out: any = {};
    for (const k of AdminService.TAX_FIELDS) if (data?.[k] !== undefined) out[k] = data[k];
    if (out.rate !== undefined) {
      const r = Number(out.rate);
      if (!Number.isFinite(r) || r < 0 || r > 100) throw new BadRequestException('rate must be between 0 and 100');
      out.rate = r;
    }
    if (out.appliesTo !== undefined && (!Array.isArray(out.appliesTo) || !out.appliesTo.every((a: any) => ['SERVICE', 'PRODUCT', 'AMC', 'PLATFORM_FEE'].includes(a)))) {
      throw new BadRequestException('appliesTo must list SERVICE, PRODUCT, AMC or PLATFORM_FEE');
    }
    for (const k of ['validFrom', 'validTo']) if (out[k] === '') out[k] = null;
    if (out.hsnCode === '') out.hsnCode = null;
    if (out.productCategoryId === '') out.productCategoryId = null;
    return out;
  }

  async createTax(data: any, actorId?: string) {
    const payload = { ...this.pickTaxFields(data), approvalStatus: 'PENDING_CA' };
    payload.appliesTo = payload.appliesTo || ['SERVICE'];
    if (!payload.name || payload.rate === undefined) throw new BadRequestException('name and rate are required');
    await this.assertNoTaxConfigOverlap(payload);
    const created = await this.prisma.taxConfig.create({ data: payload });
    if (actorId) await logAudit(this.prisma, { actorId, actorRole: UserRole.ADMIN, action: 'TAX_RULE_CREATED', targetType: 'TaxConfig', targetId: created.id, metadata: { after: created, note: 'Pending CA approval — not used for pricing until approved' } });
    return created;
  }

  async updateTax(id: string, data: any, actorId?: string) {
    const existing = await this.prisma.taxConfig.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Tax rate not found');
    const patch = this.pickTaxFields(data);
    await this.assertNoTaxConfigOverlap({ ...existing, ...patch }, id);
    // normalise both sides (Decimal → number, Date/date string → ISO) before comparing
    const norm = (k: string, v: any) => (v == null || v === '' ? null : k === 'rate' ? Number(v) : k === 'validFrom' || k === 'validTo' ? new Date(v).toISOString() : Array.isArray(v) ? [...v].sort().join(',') : v);
    const rateChanged = AdminService.TAX_RATE_FIELDS.some((k) => patch[k] !== undefined && norm(k, patch[k]) !== norm(k, (existing as any)[k]));
    const reactivated = patch.isActive === true && !existing.isActive;
    if (rateChanged || reactivated) Object.assign(patch, { approvalStatus: 'PENDING_CA', approvedBy: null, approvedAt: null, approvalNote: null });
    const updated = await this.prisma.taxConfig.update({ where: { id }, data: patch });
    if (actorId) await logAudit(this.prisma, { actorId, actorRole: UserRole.ADMIN, action: 'TAX_RULE_UPDATED', targetType: 'TaxConfig', targetId: id, metadata: { before: existing, after: updated, needsReapproval: rateChanged || reactivated } });
    return updated;
  }

  /** A super admin records the CA/legal verification; only then is the rule used for pricing. */
  async approveTax(id: string, actor: { sub: string; role: UserRole }, note: string) {
    const existing = await this.prisma.taxConfig.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Tax rate not found');
    if (!note || String(note).trim().length < 10) throw new BadRequestException('Record how the CA verified this rule (at least 10 characters)');
    const updated = await this.prisma.taxConfig.update({
      where: { id }, data: { approvalStatus: 'APPROVED', approvedBy: actor.sub, approvedAt: new Date(), approvalNote: String(note).trim() },
    });
    await logAudit(this.prisma, { actorId: actor.sub, actorRole: actor.role, action: 'TAX_RULE_APPROVED', targetType: 'TaxConfig', targetId: id, metadata: { before: existing.approvalStatus, rate: Number(existing.rate), hsnCode: existing.hsnCode, appliesTo: existing.appliesTo, note: String(note).trim() } });
    return updated;
  }

  /** Can every active service be priced by the engine? (missing/unapproved GST rules, conflicts) */
  async pricingReadiness() {
    const services = await this.prisma.service.findMany({ where: { isActive: true }, include: { category: true }, orderBy: { name: 'asc' } });
    const blocked: { serviceId: string; service: string; category: string; problems: string[] }[] = [];
    for (const svc of services) {
      const { problems } = await resolveServicePricingParams(this.prisma, { lines: [{ service: svc as any, amount: Number(svc.basePrice) }], category: (svc as any).category });
      if (problems.length) blocked.push({ serviceId: svc.id, service: svc.name, category: (svc as any).category?.name || '', problems });
    }
    const categories = await this.prisma.serviceCategory.findMany({ where: { isActive: true }, select: { id: true, name: true, serviceModel: true, partnerGstProfile: true, gstSection95Status: true }, orderBy: { name: 'asc' } });
    return { enabled: await pricingEngineEnabled(this.prisma), ready: blocked.length === 0, activeServices: services.length, blocked, categories };
  }

  /** Super admin turns the engine on (only when ready) or off (always allowed). Audited. */
  async setPricingEngine(actor: { sub: string; role: UserRole }, enabled: boolean, reason: string) {
    if (!reason || String(reason).trim().length < 10) throw new BadRequestException('Give a reason (at least 10 characters)');
    if (enabled) {
      const r = await this.pricingReadiness();
      if (!r.ready) throw new BadRequestException(`Not ready: ${r.blocked.length} active service(s) can't be priced yet — e.g. ${r.blocked[0].service}: ${r.blocked[0].problems[0]}`);
    }
    const before = await pricingEngineEnabled(this.prisma);
    await this.prisma.siteSetting.upsert({ where: { key: PRICING_ENGINE_SETTING }, update: { value: String(enabled) }, create: { key: PRICING_ENGINE_SETTING, value: String(enabled), group: 'pricing' } as any });
    await logAudit(this.prisma, { actorId: actor.sub, actorRole: actor.role, action: enabled ? 'PRICING_ENGINE_ENABLED' : 'PRICING_ENGINE_DISABLED', targetType: 'SiteSetting', targetId: PRICING_ENGINE_SETTING, metadata: { before, after: enabled, reason: String(reason).trim() } });
    return { enabled };
  }

  /**
   * Admin calculation preview — the real pricing engine, nothing written (no booking, payment, invoice
   * or ledger entry). What-if overrides for the supplier model and partner GST profile are allowed.
   */
  async previewPricing(b: { serviceId: string; cityId?: string; amount?: number; discount?: number; extraWork?: number; slotStart?: string; emergency?: boolean; serviceModel?: string; partnerGstProfile?: string }) {
    const svc = await this.prisma.service.findUnique({ where: { id: b?.serviceId }, include: { category: true } });
    if (!svc) throw new NotFoundException('Service not found');
    let amount = Number(b.amount);
    let minimumCharge = 0;
    if (!(amount > 0)) {
      const city = b.cityId ? await this.prisma.city.findUnique({ where: { id: b.cityId } }) : null;
      const cityPrice = city ? await this.cities.getServicePrice(city.name, svc.id) : null;
      amount = cityPrice !== null ? cityPrice : Number(svc.basePrice);
      const priced = await priceServiceBooking(this.prisma, svc, b.cityId || null, amount);
      minimumCharge = priced.minimumChargeAdjustment;
      amount = priced.serviceAmount;
    }
    const category = { ...(svc as any).category, ...(b.serviceModel ? { serviceModel: b.serviceModel } : {}), ...(b.partnerGstProfile ? { partnerGstProfile: b.partnerGstProfile } : {}) };
    const discount = Math.max(0, Number(b.discount) || 0);
    const { params, problems } = await resolveServicePricingParams(this.prisma, {
      lines: [{ service: svc as any, amount }], category, cityId: b.cityId || null, discount, slotStart: b.slotStart || null, emergency: !!b.emergency,
    });
    if (!params) return { valid: false, problems: ['This category has no service model (legacy pricing)'], amount };
    const result = computeServicePricing(params, { lineAmounts: [amount], discount, extraWork: Number(b.extraWork) || 0 });
    return { valid: problems.length === 0, problems, amount, minimumChargeAdjustment: minimumCharge, params, result, note: 'Preview only — nothing was booked, charged, invoiced or posted.' };
  }

  async deleteTax(id: string, actorId?: string) {
    const existing = await this.prisma.taxConfig.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Tax rate not found');
    const deleted = await this.prisma.taxConfig.delete({ where: { id } });
    if (actorId) await logAudit(this.prisma, { actorId, actorRole: UserRole.ADMIN, action: 'TAX_RULE_DELETED', targetType: 'TaxConfig', targetId: id, metadata: { before: existing } });
    return deleted;
  }

  // ─── Seasonal Ads ─────────────────────────────────────────────────────

  async listAds(type?: string) {
    return this.prisma.seasonalAd.findMany({
      where: type ? { type } : {},
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
    }).catch(() => []);
  }

  async createAd(data: any) {
    assertNoNewInlineImages(data.imageUrl);
    const created = await this.prisma.seasonalAd.create({ data: { ...data, cityFilter: data.cityFilter || [] } });
    if (touchesAny(data, ['imageUrl'])) await this.linkMedia(MediaEntityType.MARKETING, created.id, created.imageUrl);
    return created;
  }

  async updateAd(id: string, data: any) {
    await this.guardInlineImages([data.imageUrl], () => this.prisma.seasonalAd.findUnique({ where: { id } }).then((a) => a?.imageUrl));
    const updated = await this.prisma.seasonalAd.update({ where: { id }, data });
    if (touchesAny(data, ['imageUrl'])) await this.linkMedia(MediaEntityType.MARKETING, id, updated.imageUrl);
    return updated;
  }

  async deleteAd(id: string) {
    return this.prisma.seasonalAd.delete({ where: { id } }).catch((e) => { throw e; });
  }

  // ─── Staff ────────────────────────────────────────────────────────────

  async listStaff() {
    return this.prisma.staffMember.findMany({ orderBy: { joinedAt: 'desc' } }).catch(() => []);
  }

  async createStaff(data: { name: string; email: string; phone?: string; role?: string; department?: string }) {
    return this.prisma.staffMember.create({ data }).catch((e) => { throw e; });
  }

  async updateStaff(id: string, data: any) {
    return this.prisma.staffMember.update({ where: { id }, data }).catch((e) => { throw e; });
  }

  async deleteStaff(id: string) {
    return this.prisma.staffMember.delete({ where: { id } }).catch((e) => { throw e; });
  }

  // ─── Reviews management ───────────────────────────────────────────────

  async listReviews(opts: { q?: string; limit?: number }) {
    return this.prisma.review.findMany({
      where: {
        ...(opts.q ? { OR: [{ comment: { contains: opts.q, mode: 'insensitive' } }] } : {}),
      },
      include: {
        user: { select: { name: true, phone: true } },
        service: { select: { name: true } },
        vendor: { select: { fullName: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: opts.limit || 100,
    });
  }

  async deleteReview(id: string) {
    return this.prisma.review.delete({ where: { id } });
  }

  // ─── CRM Leads ───────────────────────────────────────────────────────

  async listLeads(opts: { status?: string; source?: string; q?: string; limit?: number }) {
    return this.prisma.lead.findMany({
      where: {
        ...(opts.status ? { status: opts.status as any } : {}),
        ...(opts.source ? { source: opts.source as any } : {}),
        ...(opts.q ? { OR: [
          { customerName: { contains: opts.q, mode: 'insensitive' } },
          { customerPhone: { contains: opts.q } },
          { customerEmail: { contains: opts.q, mode: 'insensitive' } },
        ]} : {}),
      },
      include: { agent: { select: { name: true, phone: true } }, activities: { orderBy: { createdAt: 'desc' }, take: 1 } },
      orderBy: { createdAt: 'desc' },
      take: opts.limit || 100,
    });
  }

  async getLead(id: string) {
    return this.prisma.lead.findUnique({
      where: { id },
      include: { agent: { select: { name: true, phone: true } }, activities: { orderBy: { createdAt: 'desc' } } },
    });
  }

  async updateLeadStatus(id: string, status: string, notes?: string, lostReason?: string) {
    return this.prisma.lead.update({ where: { id }, data: { status: status as any, notes, lostReason } });
  }

  async assignLead(id: string, agentId: string) {
    return this.prisma.lead.update({ where: { id }, data: { assignedAgentId: agentId } });
  }

  async deleteLead(id: string) {
    return this.prisma.lead.delete({ where: { id } });
  }

  async crmFunnel() {
    const grouped = await this.prisma.lead.groupBy({ by: ['status'], _count: true });
    const result: Record<string, number> = {};
    grouped.forEach((g) => { result[g.status] = g._count; });
    return result;
  }

  // ─── AMC ────────────────────────────────────────────────────────────

  async listAmcPlans() {
    return this.prisma.amcPlan.findMany({ orderBy: { priceYearly: 'asc' } });
  }

  async createAmcPlan(data: any) {
    const { serviceKeys, features, ...rest } = data;
    return this.prisma.amcPlan.create({ data: { ...rest, includedServices: serviceKeys || rest.includedServices || [] } });
  }

  async updateAmcPlan(id: string, data: any) {
    const { serviceKeys, features, ...rest } = data;
    if (serviceKeys) rest.includedServices = serviceKeys;
    return this.prisma.amcPlan.update({ where: { id }, data: rest });
  }

  async deleteAmcPlan(id: string) {
    return this.prisma.amcPlan.delete({ where: { id } });
  }

  async listAmcSubscriptions(status?: string) {
    return this.prisma.amcSubscription.findMany({
      where: status ? { status: status as any } : {},
      include: { plan: { select: { name: true } }, user: { select: { name: true, phone: true } } },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }

  // ─── Invoices ────────────────────────────────────────────────────────

  async listInvoices(opts: { q?: string; limit?: number }) {
    return this.prisma.invoice.findMany({
      where: opts.q ? { invoiceNumber: { contains: opts.q, mode: 'insensitive' } } : {},
      include: {
        order: {
          include: { customer: { select: { name: true, phone: true } } },
        },
      },
      orderBy: { generatedAt: 'desc' },
      take: opts.limit || 100,
    });
  }

  async getInvoice(id: string) {
    return this.prisma.invoice.findUnique({
      where: { id },
      include: { order: { include: { customer: true, items: { include: { product: true } } } } },
    });
  }

  // Was previously a third, undocumented copy of the GST math (didn't call
  // computeInvoiceBreakdown at all) — the one actually wired to the admin "Generate
  // Invoice" button. Now routes through the same billing engine as every other
  // invoice-generation path (see InvoicesService.generateForOrder).
  //
  // Also the manual retry path for OrdersService.autoGenerateInvoice()'s own fire-and-forget
  // failures (invoiceGenerationFailed/invoiceGenerationError on Order) — generateForOrder()
  // is idempotent (returns the existing Invoice if one already exists), so re-running this
  // after a fix (e.g. missing SiteSetting/GST config) can never create a duplicate invoice.
  async generateInvoice(orderId: string) {
    const order = await this.prisma.order.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundException('Order not found');
    try {
      const invoice = await this.invoices.generateForOrder(orderId);
      await this.prisma.order.update({
        where: { id: orderId },
        data: { invoiceGenerationFailed: false, invoiceGenerationError: null },
      });
      return invoice;
    } catch (e) {
      await this.prisma.order.update({
        where: { id: orderId },
        data: { invoiceGenerationFailed: true, invoiceGenerationError: String(e.message || e).slice(0, 1000) },
      }).catch(() => {});
      throw e;
    }
  }

  // ─── Corporate ────────────────────────────────────────────────────────

  async listCorporate() {
    return this.prisma.corporateAccount.findMany({
      include: { members: { select: { id: true } } },
      orderBy: { createdAt: 'desc' },
    });
  }

  async getCorporate(id: string) {
    return this.prisma.corporateAccount.findUnique({ where: { id }, include: { members: { include: { user: { select: { name: true, phone: true, email: true } } } } } });
  }

  async updateCorporate(id: string, data: any) {
    return this.prisma.corporateAccount.update({ where: { id }, data });
  }

  // ─── Wallet Transactions ──────────────────────────────────────────────

  async listWalletTransactions(opts: { userId?: string; type?: string; reason?: string; limit?: number }) {
    return this.prisma.walletTransaction.findMany({
      where: {
        ...(opts.userId ? { userId: opts.userId } : {}),
        ...(opts.type ? { type: opts.type as any } : {}),
        ...(opts.reason ? { reason: opts.reason as any } : {}),
      },
      include: { user: { select: { name: true, phone: true } } },
      orderBy: { createdAt: 'desc' },
      take: opts.limit || 100,
    });
  }

  // ─── Vendor Earnings & Payouts (frontend/admin/partner-earnings.html) ─
  // Previously called /admin/vendor-earnings and /admin/vendor-payouts, neither of which
  // existed anywhere in the backend — every action on that admin screen 404'd. Payout
  // recording itself is delegated to SettlementsService (Phase 1), the single source of
  // truth for manual partner settlement record-keeping.
  async vendorEarningsSummary(q?: string, payoutStatus?: string) {
    const vendors = await this.prisma.serviceVendor.findMany({
      where: {
        ...(q ? { fullName: { contains: q, mode: 'insensitive' as const } } : {}),
        ...(payoutStatus === 'PENDING' ? { pendingPayout: { gt: 0 } } : {}),
        ...(payoutStatus === 'PAID' ? { pendingPayout: 0 } : {}),
      },
      select: {
        id: true, fullName: true, baseCity: true, totalEarnings: true,
        pendingPayout: true, completedJobs: true, rating: true,
      },
      orderBy: { pendingPayout: 'desc' },
    });
    const vendorIds = vendors.map((v) => v.id);
    const commissionAgg = vendorIds.length
      ? await this.prisma.order.groupBy({
          by: ['vendorId'],
          where: { vendorId: { in: vendorIds }, status: { in: ['COMPLETED', 'INVOICED', 'CLOSED'] as any[] } },
          _sum: { remontCommission: true },
        })
      : [];
    const commissionByVendor = new Map(commissionAgg.map((c) => [c.vendorId, Number(c._sum.remontCommission || 0)]));

    return vendors.map((v) => ({
      vendorId: v.id,
      vendorName: v.fullName,
      city: v.baseCity,
      // Decimal fields serialize to JSON strings (decimal.js's toJSON = toString()) — must be
      // Number()-converted here, same as totalPaid/commission below, or client-side summing
      // (partner-earnings.html's summary cards) silently does string concatenation → NaN.
      totalEarnings: Number(v.totalEarnings),
      pendingPayout: Number(v.pendingPayout),
      totalPaid: Number(v.totalEarnings) - Number(v.pendingPayout),
      commission: commissionByVendor.get(v.id) || 0,
      jobsCompleted: v.completedJobs,
      rating: v.rating,
    }));
  }

  async vendorPayout(adminId: string, vendorId: string, amount: number, mode: SettlementMode, referenceNumber?: string, notes?: string) {
    return this.settlements.record(vendorId, amount, mode, adminId, referenceNumber, notes);
  }

  async exportWalletTransactions() {
    return this.prisma.walletTransaction.findMany({
      include: { user: { select: { name: true, phone: true } } },
      orderBy: { createdAt: 'desc' },
      take: 5000,
    });
  }

  // ─── Servicemen Enquiries ─────────────────────────────────────────────

  async listServicemenEnquiries() {
    // Was filtering on 'PENDING'/'UNDER_REVIEW' — neither is a valid VendorStatus value
    // (the enum is PENDING_VERIFICATION/ACTIVE/SUSPENDED/REJECTED), so this always
    // silently returned zero rows regardless of how many vendors were actually pending.
    return this.prisma.serviceVendor.findMany({
      where: { status: VendorStatus.PENDING_VERIFICATION },
      include: {
        user: { select: { name: true, phone: true, email: true, createdAt: true } },
        documents: true,
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  // ─── Coupons management ───────────────────────────────────────────────

  async listCoupons() {
    return this.prisma.coupon.findMany({ orderBy: { createdAt: 'desc' } });
  }

  async createCoupon(data: any) {
    return this.prisma.coupon.create({ data });
  }

  async updateCoupon(id: string, data: any) {
    return this.prisma.coupon.update({ where: { id }, data });
  }

  async deleteCoupon(id: string) {
    return this.prisma.coupon.delete({ where: { id } });
  }

  // ─── Membership plans ─────────────────────────────────────────────────

  async listMembershipPlans() {
    return this.prisma.membershipPlan.findMany({ orderBy: { priceMonthly: 'asc' } });
  }

  async createMembershipPlan(data: any) {
    return this.prisma.membershipPlan.create({ data });
  }

  async updateMembershipPlan(id: string, data: any) {
    return this.prisma.membershipPlan.update({ where: { id }, data });
  }

  // ─── Customers (CRM) ──────────────────────────────────────────────────
  async listCustomers(opts: { q?: string; limit?: number; offset?: number; cityId?: string }) {
    const where: any = { role: 'CUSTOMER' };
    if (opts.q) {
      where.OR = [
        { name: { contains: opts.q, mode: 'insensitive' } },
        { phone: { contains: opts.q } },
        { email: { contains: opts.q, mode: 'insensitive' } },
      ];
    }
    if (opts.cityId) where.cityId = opts.cityId;
    const [customers, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        select: {
          id: true, name: true, phone: true, email: true, createdAt: true,
          isBlocked: true, walletBalance: true, cityId: true,
          _count: { select: { orders: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: opts.limit || 100,
        skip: opts.offset || 0,
      }),
      this.prisma.user.count({ where }),
    ]);
    return { customers, total };
  }

  async getCustomer(id: string) {
    return this.prisma.user.findUnique({
      where: { id },
      include: {
        orders: {
          orderBy: { createdAt: 'desc' },
          take: 10,
          select: { id: true, orderNumber: true, status: true, totalAmount: true, createdAt: true },
        },
        addresses: true,
        walletTransactions: { orderBy: { createdAt: 'desc' }, take: 5 },
        _count: { select: { orders: true } },
      },
    });
  }

  // ─── Reports ──────────────────────────────────────────────────────────
  async salesReport(opts: { from?: string; to?: string }) {
    const from = opts.from ? new Date(opts.from) : new Date(Date.now() - 30 * 86400000);
    const to = opts.to ? new Date(opts.to) : new Date();
    // "Top selling" must not count line items from orders that never actually resulted in a
    // sale — a CANCELLED/REFUNDED order's items would otherwise inflate these rankings.
    const sellableOrder = { status: { notIn: ['CANCELLED', 'REFUNDED'] as any[] } };
    const [orders, revenue, byStatus, topProductsRaw, topServicesRaw, byChannel, avgValue] = await Promise.all([
      this.prisma.order.count({ where: { createdAt: { gte: from, lte: to } } }),
      this.prisma.order.aggregate({
        where: { createdAt: { gte: from, lte: to }, paymentStatus: 'PAID' },
        _sum: { totalAmount: true, remontCommission: true },
      }),
      this.prisma.order.groupBy({
        by: ['status'],
        where: { createdAt: { gte: from, lte: to } },
        _count: true,
        _sum: { totalAmount: true },
      }),
      this.prisma.orderItem.groupBy({
        by: ['productId'],
        where: { order: { createdAt: { gte: from, lte: to }, ...sellableOrder } },
        _count: { id: true },
        _sum: { totalPrice: true },
        orderBy: { _count: { id: 'desc' } },
        take: 10,
      }),
      this.prisma.orderServiceItem.groupBy({
        by: ['serviceId'],
        where: { order: { createdAt: { gte: from, lte: to }, ...sellableOrder } },
        _count: { id: true },
        _sum: { totalPrice: true },
        orderBy: { _count: { id: 'desc' } },
        take: 10,
      }),
      this.prisma.order.groupBy({ by: ['channel'], where: { createdAt: { gte: from, lte: to } }, _count: true }),
      this.prisma.order.aggregate({
        where: { createdAt: { gte: from, lte: to }, paymentStatus: 'PAID' },
        _avg: { totalAmount: true },
      }),
    ]);

    const [productNames, serviceNames] = await Promise.all([
      this.prisma.product.findMany({ where: { id: { in: topProductsRaw.map((p) => p.productId) } }, select: { id: true, name: true } }),
      this.prisma.service.findMany({ where: { id: { in: topServicesRaw.map((s) => s.serviceId) } }, select: { id: true, name: true } }),
    ]);
    const productNameById = new Map(productNames.map((p) => [p.id, p.name]));
    const serviceNameById = new Map(serviceNames.map((s) => [s.id, s.name]));

    const topProducts = topProductsRaw.map((p) => ({
      productId: p.productId,
      name: productNameById.get(p.productId) || 'Unknown product',
      count: p._count?.id || 0,
      revenue: Number(p._sum?.totalPrice || 0),
    }));
    const topServices = topServicesRaw.map((s) => ({
      serviceId: s.serviceId,
      name: serviceNameById.get(s.serviceId) || 'Unknown service',
      count: s._count?.id || 0,
      revenue: Number(s._sum?.totalPrice || 0),
    }));

    return {
      period: { from, to },
      summary: {
        totalOrders: orders,
        totalRevenue: Number(revenue._sum.totalAmount || 0),
        platformCommission: Number(revenue._sum.remontCommission || 0),
        avgOrderValue: Number(avgValue._avg.totalAmount || 0),
      },
      byStatus,
      topProducts,
      topServices,
      byChannel,
    };
  }

  async ordersReport(opts: { from?: string; to?: string; status?: string }) {
    const from = opts.from ? new Date(opts.from) : new Date(Date.now() - 30 * 86400000);
    const to = opts.to ? new Date(opts.to) : new Date();
    const where: any = { createdAt: { gte: from, lte: to } };
    if (opts.status) where.status = opts.status;
    const [orders, byStatus, byChannel, avgValue] = await Promise.all([
      this.prisma.order.findMany({
        where,
        select: {
          id: true, orderNumber: true, status: true, totalAmount: true,
          paymentStatus: true, channel: true, createdAt: true,
          customer: { select: { name: true, phone: true } },
          vendor: { select: { fullName: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 500,
      }),
      this.prisma.order.groupBy({ by: ['status'], where, _count: true, _sum: { totalAmount: true } }),
      this.prisma.order.groupBy({ by: ['channel'], where, _count: true }),
      this.prisma.order.aggregate({ where: { ...where, paymentStatus: 'PAID' }, _avg: { totalAmount: true } }),
    ]);
    return {
      period: { from, to },
      orders,
      byStatus,
      byChannel,
      avgOrderValue: Number(avgValue._avg.totalAmount || 0),
    };
  }

  async vendorReport() {
    const [topVendors, pendingApprovals, byCity] = await Promise.all([
      this.prisma.serviceVendor.findMany({
        where: { status: 'ACTIVE' as any },
        select: {
          id: true, fullName: true, rating: true, totalEarnings: true, completedJobs: true,
          skills: true, baseCity: true, user: { select: { phone: true } },
        },
        orderBy: { completedJobs: 'desc' },
        take: 50,
      }),
      this.prisma.serviceVendor.count({ where: { status: { in: ['PENDING', 'PENDING_VERIFICATION'] as any } } }),
      this.prisma.serviceVendor.groupBy({ by: ['baseCity'], _count: true }),
    ]);
    return { topVendors, pendingApprovals, byCity };
  }

  async financialReport(opts: { from?: string; to?: string }) {
    const from = opts.from ? new Date(opts.from) : new Date(Date.now() - 30 * 86400000);
    const to = opts.to ? new Date(opts.to) : new Date();
    const [revenue, byGateway, recentTx, refunds, walletCredits] = await Promise.all([
      this.prisma.order.aggregate({
        where: { createdAt: { gte: from, lte: to }, paymentStatus: 'PAID' },
        _sum: { totalAmount: true, gstAmount: true, remontCommission: true },
        _count: true,
      }),
      this.prisma.paymentTransaction.groupBy({
        by: ['gateway'],
        where: { createdAt: { gte: from, lte: to }, status: 'PAID' },
        _count: true,
        _sum: { amount: true },
      }),
      this.prisma.paymentTransaction.findMany({
        where: { createdAt: { gte: from, lte: to } },
        select: { gateway: true, status: true, amount: true, createdAt: true, gatewayOrderId: true },
        orderBy: { createdAt: 'desc' },
        take: 200,
      }),
      this.prisma.order.count({ where: { createdAt: { gte: from, lte: to }, paymentStatus: 'REFUNDED' } }),
      this.prisma.walletTransaction.aggregate({
        where: { createdAt: { gte: from, lte: to }, type: 'CREDIT' },
        _sum: { amount: true },
        _count: true,
      }),
    ]);
    return {
      period: { from, to },
      revenue: {
        gross: Number(revenue._sum.totalAmount || 0),
        gst: Number(revenue._sum.gstAmount || 0),
        commission: Number(revenue._sum.remontCommission || 0),
        paidOrders: revenue._count,
      },
      byGateway,
      recentTransactions: recentTx,
      refunds,
      walletCredits: { total: Number(walletCredits._sum.amount || 0), count: walletCredits._count },
    };
  }

  // ─── Payment Dashboard (Section 9: complete payment management) ───────
  // Everything here is computed live from PaymentTransaction/Order/RefundRequest/
  // PartnerSettlement — no separately-maintained ledger table, so there's nothing to keep
  // in sync and no manual calculation anywhere in the numbers below.
  private bucketKey(date: Date, bucket: 'day' | 'week' | 'month'): string {
    const d = new Date(date);
    if (bucket === 'month') return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    if (bucket === 'week') {
      const oneJan = new Date(d.getFullYear(), 0, 1);
      const week = Math.ceil(((d.getTime() - oneJan.getTime()) / 86400000 + oneJan.getDay() + 1) / 7);
      return `${d.getFullYear()}-W${String(week).padStart(2, '0')}`;
    }
    return d.toISOString().slice(0, 10);
  }

  async paymentDashboard(opts: { from?: string; to?: string; bucket?: 'day' | 'week' | 'month' }) {
    const from = opts.from ? new Date(opts.from) : new Date(Date.now() - 30 * 86400000);
    const to = opts.to ? new Date(opts.to) : new Date();
    const bucket = opts.bucket || 'day';

    const [totalCollection, pendingCollection, failedPayments, refundsAgg, settlementsAgg, codVsOnline, ordersInRange] = await Promise.all([
      this.prisma.paymentTransaction.aggregate({ where: { createdAt: { gte: from, lte: to }, status: 'PAID' }, _sum: { amount: true }, _count: true }),
      this.prisma.order.aggregate({ where: { createdAt: { gte: from, lte: to }, paymentStatus: { in: ['PENDING', 'PARTIAL'] as any[] } }, _sum: { totalAmount: true, walletUsed: true }, _count: true }),
      this.prisma.paymentTransaction.aggregate({ where: { createdAt: { gte: from, lte: to }, status: 'FAILED' }, _sum: { amount: true }, _count: true }),
      this.prisma.refundRequest.aggregate({ where: { createdAt: { gte: from, lte: to }, status: { in: ['APPROVED', 'PARTIALLY_APPROVED', 'PROCESSED'] as any[] } }, _sum: { approvedAmount: true }, _count: true }),
      this.prisma.partnerSettlement.aggregate({ where: { paidAt: { gte: from, lte: to } }, _sum: { amount: true }, _count: true }),
      this.prisma.order.groupBy({ by: ['paymentMethod'], where: { createdAt: { gte: from, lte: to } }, _sum: { totalAmount: true }, _count: true }),
      this.prisma.order.findMany({ where: { createdAt: { gte: from, lte: to }, paymentStatus: 'PAID' }, select: { totalAmount: true, createdAt: true } }),
    ]);

    const outstandingAmount = Math.max(0, Number(pendingCollection._sum.totalAmount || 0) - Number(pendingCollection._sum.walletUsed || 0));

    const trendMap = new Map<string, number>();
    for (const o of ordersInRange) {
      const key = this.bucketKey(o.createdAt, bucket);
      trendMap.set(key, (trendMap.get(key) || 0) + Number(o.totalAmount));
    }
    const trend = [...trendMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([period, amount]) => ({ period, amount }));

    return {
      period: { from, to, bucket },
      totalCollection: { amount: Number(totalCollection._sum.amount || 0), count: totalCollection._count },
      pendingCollection: { count: pendingCollection._count },
      failedPayments: { amount: Number(failedPayments._sum.amount || 0), count: failedPayments._count },
      refunds: { amount: Number(refundsAgg._sum.approvedAmount || 0), count: refundsAgg._count },
      partnerSettlements: { amount: Number(settlementsAgg._sum.amount || 0), count: settlementsAgg._count },
      codVsOnline: codVsOnline.map((g) => ({ paymentMethod: g.paymentMethod, amount: Number(g._sum.totalAmount || 0), count: g._count })),
      outstandingAmount,
      trend,
    };
  }

  /** Full financial trail for one order/booking — every PaymentTransaction and RefundRequest against it. */
  async getOrderLedger(orderId: string) {
    const order = await this.prisma.order.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundException('Order not found');
    const [transactions, refundRequests] = await Promise.all([
      this.prisma.paymentTransaction.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' } }),
      this.prisma.refundRequest.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' } }),
    ]);
    const paidAmount = transactions.filter((t) => t.status === 'PAID').reduce((s, t) => s + Number(t.amount), 0);
    const balanceDue = Math.max(0, Number(order.totalAmount) - paidAmount - Number(order.walletUsed));
    return {
      order,
      transactions,
      refundRequests,
      summary: { totalAmount: order.totalAmount, walletUsed: order.walletUsed, paidAmount, balanceDue },
    };
  }

  /** Full financial trail for one partner — settlements paid, and the completed jobs behind their earnings. */
  async getPartnerLedger(vendorId: string) {
    const vendor = await this.prisma.serviceVendor.findUnique({ where: { id: vendorId } });
    if (!vendor) throw new NotFoundException('Partner not found');
    const [settlements, completedOrders] = await Promise.all([
      this.prisma.partnerSettlement.findMany({ where: { vendorId }, orderBy: { paidAt: 'desc' } }),
      this.prisma.order.findMany({
        where: { vendorId, status: { in: ['COMPLETED', 'INVOICED', 'CLOSED'] as any[] } },
        select: { id: true, orderNumber: true, totalAmount: true, vendorPayout: true, remontCommission: true, completedAt: true },
        orderBy: { completedAt: 'desc' },
        take: 100,
      }),
    ]);
    return {
      vendor: { id: vendor.id, fullName: vendor.fullName, totalEarnings: Number(vendor.totalEarnings), pendingPayout: Number(vendor.pendingPayout) },
      settlements,
      completedOrders,
    };
  }

  // ─── Payment Transactions ─────────────────────────────────────────────
  async listPaymentTransactions(opts: { status?: string; gateway?: string; limit?: number; offset?: number }) {
    const where: any = {};
    if (opts.status) where.status = opts.status;
    if (opts.gateway) where.gateway = opts.gateway;
    const [transactions, total] = await Promise.all([
      this.prisma.paymentTransaction.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: opts.limit || 100,
        skip: opts.offset || 0,
      }),
      this.prisma.paymentTransaction.count({ where }),
    ]);
    // PaymentTransaction.orderId is a loose, non-FK string (see schema comment) — no Prisma
    // relation to join through, so resolve orderNumber with one extra batched lookup instead
    // of leaving the frontend to guess at a `.order` relation that never existed.
    const orderIds = [...new Set(transactions.map((t) => t.orderId).filter(Boolean))] as string[];
    const orders = orderIds.length
      ? await this.prisma.order.findMany({ where: { id: { in: orderIds } }, select: { id: true, orderNumber: true } })
      : [];
    const orderNumberById = new Map(orders.map((o) => [o.id, o.orderNumber]));
    const enriched = transactions.map((t) => ({
      ...t,
      orderNumber: t.isWalletTopup ? 'Wallet Top-up' : (t.orderId ? orderNumberById.get(t.orderId) || null : null),
    }));
    return { transactions: enriched, total };
  }

  async markPaymentFailed(id: string, reason?: string) {
    const tx = await this.prisma.paymentTransaction.findUnique({ where: { id } });
    if (!tx) throw new NotFoundException('Payment transaction not found');
    if (tx.status === 'PAID') throw new BadRequestException('Cannot mark a completed payment as failed');
    return this.prisma.paymentTransaction.update({
      where: { id },
      data: { status: 'FAILED', failureReason: reason || 'Manually marked failed by admin' },
    });
  }

  // ─── Integrations Config ──────────────────────────────────────────────
  /** Secrets come back masked ("••••" + last 4) — the full value never leaves the server. */
  async getIntegrations() {
    const settings = await this.prisma.siteSetting.findMany({
      where: { group: { in: INTEGRATION_GROUPS } },
    });
    const grouped: Record<string, any> = {};
    for (const s of settings) {
      if (!grouped[s.group]) grouped[s.group] = {};
      grouped[s.group][s.key] = isSecretSettingKey(s.key) ? maskSecret(s.value) : s.value;
    }
    return grouped;
  }

  /**
   * Saves one integration group. A masked value sent back by the form means "unchanged". A key
   * that already belongs to another settings group is refused, so this cannot rewrite general
   * settings. Every change is audit-logged with the key names only — never the values.
   */
  async updateIntegration(group: string, data: Record<string, string>, actor?: { sub: string; role: UserRole }) {
    if (!INTEGRATION_GROUPS.includes(group)) throw new BadRequestException('Unknown integration group');
    const entries = Object.entries(data || {}).filter(([, value]) => typeof value === 'string' && !isMasked(value));
    if (!entries.length) return { success: true, changed: [] };
    const existing = await this.prisma.siteSetting.findMany({ where: { key: { in: entries.map(([k]) => k) } } });
    const foreign = existing.filter((e) => e.group !== group).map((e) => e.key);
    if (foreign.length) throw new BadRequestException(`Not ${group} settings: ${foreign.join(', ')}`);
    const before = new Map(existing.map((e) => [e.key, e.value]));
    const changed = entries.filter(([k, v]) => before.get(k) !== v).map(([k]) => k);
    const ops = entries.map(([key, value]) =>
      this.prisma.siteSetting.upsert({
        where: { key },
        create: { key, value, label: key.replace(/_/g, ' '), group },
        update: { value },
      }),
    );
    await Promise.all(ops);
    if (actor && changed.length) {
      await logAudit(this.prisma, {
        actorId: actor.sub, actorRole: actor.role, action: 'INTEGRATION_UPDATED', targetType: 'Integration', targetId: group,
        metadata: { keys: changed, secretKeys: changed.filter(isSecretSettingKey) },
      });
    }
    // Live-reload payment gateway when credentials change — no server restart needed
    if (group === 'payment') await this.payments.reinitialize();
    return { success: true };
  }

  // ─── Review approve ───────────────────────────────────────────────────
  async approveReview(id: string) {
    return this.prisma.review.update({ where: { id }, data: { isApproved: true } as any }).catch(() => null);
  }
}

// ─── Controller ─────────────────────────────────────────────────────────────

@ApiTags('Admin')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('admin')
export class AdminController {
  constructor(private admin: AdminService, private masterOrders: MasterOrdersService, private invoices: InvoicesService, private aiImages: AiImageService) {}

  // Dashboard
  @Get('stats') stats() { return this.admin.globalStats(); }
  @Get('analytics') analytics(@Query('days') days?: number) { return this.admin.getAnalytics(days ? +days : 30); }

  // Master Orders (Phase 2 scaffold — flat child-order list per master today;
  // the split-engine + admin tree view land in a later phase)
  @Get('master-orders') masterOrdersList(@Query('status') status?: string, @Query('q') q?: string, @Query('limit') limit?: number, @Query('offset') offset?: number) {
    return this.masterOrders.adminList({ status, q, limit: limit ? +limit : undefined, offset: offset ? +offset : undefined });
  }
  @Get('master-orders/:id') masterOrderDetail(@Param('id') id: string) { return this.masterOrders.adminGetById(id); }

  // Seed
  @Post('seed') seed() { return this.admin.seedData(); }

  // Users
  @Get('users') users(@Query('role') role?: UserRole, @Query('q') q?: string, @Query('limit') limit?: number, @Query('offset') offset?: number) {
    return this.admin.listUsers({ role, q, limit, offset });
  }
  @Patch('users/:id/block') block(@CurrentUser() u: JwtPayload, @Param('id') id: string, @Body() b: { block: boolean }) { return this.admin.blockUser(id, b.block, u.sub, u.role); }
  @Patch('users/:id/wallet') wallet(@Param('id') id: string, @Body() b: { amount: number; notes: string }) { return this.admin.adjustWallet(id, b.amount, b.notes); }
  @Roles(UserRole.SUPER_ADMIN)
  @Patch('users/:id/role') setRole(@CurrentUser() u: JwtPayload, @Param('id') id: string, @Body() b: { role: UserRole }) {
    return this.admin.setUserRole(u.sub, u.role, id, b.role);
  }

  // Audit
  @Roles(UserRole.SUPER_ADMIN)
  @Get('audit-logs') auditLogs(@Query('action') action?: string, @Query('limit') limit?: number, @Query('offset') offset?: number) {
    return this.admin.listAuditLogs({ action, limit: limit ? +limit : undefined, offset: offset ? +offset : undefined });
  }

  // Vendors
  @Get('vendors/pending') pending() { return this.admin.pendingVendorApprovals(); }
  @Get('vendors') allVendors(
    @Query('status') status?: VendorStatus, @Query('q') q?: string, @Query('limit') limit?: number,
    @Query('agencyOwner') agencyOwner?: string, @Query('agencyOwnerId') agencyOwnerId?: string,
  ) {
    return this.admin.allVendors({ status, q, limit, agencyOwner: agencyOwner === 'true', agencyOwnerId });
  }
  @Patch('vendors/:id/approve') approve(@Param('id') id: string) { return this.admin.approveVendor(id); }
  @Patch('vendors/:id/reject') reject(@Param('id') id: string, @Body() b: { reason: string }) { return this.admin.rejectVendor(id, b.reason); }
  @Patch('vendors/:id/suspend') suspend(@Param('id') id: string) { return this.admin.suspendVendor(id); }
  @Patch('vendors/:id/staff-type') setStaffType(@Param('id') id: string, @Body() b: { staffType: 'IN_HOUSE' | 'PARTNER' }) {
    return this.admin.setVendorStaffType(id, b.staffType);
  }
  @Patch('vendors/:id/base-hold') setBaseHold(@Param('id') id: string, @Body() b: { amount: number }) {
    return this.admin.setVendorBaseHold(id, b.amount);
  }
  @Get('vendors/:id/holds') vendorHolds(@Param('id') id: string) { return this.admin.vendorHolds(id); }
  @Post('vendors/:id/hold') createHold(@CurrentUser() u: JwtPayload, @Param('id') id: string, @Body() b: { amount: number; notes?: string }) {
    return this.admin.createAdminHold(id, b.amount, u.sub, b.notes);
  }
  @Post('vendors/:id/ledger-adjustment') postLedgerAdjustment(@CurrentUser() u: JwtPayload, @Param('id') id: string, @Body() b: { amount: number; reason: string }) {
    return this.admin.postLedgerAdjustment(id, b.amount, b.reason, u.sub);
  }
  @Post('holds/:id/release') releaseHold(@CurrentUser() u: JwtPayload, @Param('id') id: string) { return this.admin.releaseHold(id, u.sub); }
  @Post('holds/:id/forfeit') forfeitHold(@Param('id') id: string, @Body() b: { reason?: string }) { return this.admin.forfeitHold(id, b.reason); }
  @Patch('holds/:id/extend') extendHold(@Param('id') id: string, @Body() b: { releaseDueAt: string }) { return this.admin.extendHold(id, b.releaseDueAt); }
  @Roles(UserRole.SUPER_ADMIN)
  @Delete('vendors/:id') deleteVendorDirect(@Param('id') id: string) { return this.admin.deleteServiceVendorDirect(id); }

  // ─── Vendor documents — verify/reject/download (download is just the existing url) ───
  @Patch('vendors/documents/:docId/verify') verifyDoc(@Param('docId') id: string) { return this.admin.verifyVendorDocument(id); }
  @Patch('vendors/documents/:docId/reject') rejectDoc(@Param('docId') id: string) { return this.admin.rejectVendorDocument(id); }

  // ─── Vendor address/city correction requests ───────────────────────────────────────
  @Get('vendors/city-update-requests') cityUpdateRequests(@Query('status') status?: string) { return this.admin.listCityUpdateRequests(status); }
  @Patch('vendors/city-update-requests/:id/approve') approveCityUpdate(@CurrentUser() u: JwtPayload, @Param('id') id: string) {
    return this.admin.approveCityUpdate(id, u.sub);
  }
  @Patch('vendors/city-update-requests/:id/reject') rejectCityUpdate(@CurrentUser() u: JwtPayload, @Param('id') id: string) {
    return this.admin.rejectCityUpdate(id, u.sub);
  }

  // ─── Vendor bank-detail change requests ───────────────────────────────────────────
  @Patch('vendors/bank-update-requests/:id/approve') approveBankUpdate(@CurrentUser() u: JwtPayload, @Param('id') id: string) {
    return this.admin.approveBankUpdate(id, u.sub);
  }
  @Patch('vendors/bank-update-requests/:id/reject') rejectBankUpdate(@CurrentUser() u: JwtPayload, @Param('id') id: string) {
    return this.admin.rejectBankUpdate(id, u.sub);
  }

  // ─── Phase 2: Agency Partner Management ────────────────────────────
  @Patch('agencies/:id/approve') approveAgency(@CurrentUser() u: JwtPayload, @Param('id') id: string) { return this.admin.approveAgency(id, u.sub); }
  @Patch('agencies/:id/suspend') suspendAgency(@CurrentUser() u: JwtPayload, @Param('id') id: string) { return this.admin.suspendAgency(id, u.sub); }
  @Patch('agencies/members/:id/freeze') freezeMember(@CurrentUser() u: JwtPayload, @Param('id') id: string) { return this.admin.freezeMember(id, u.sub); }
  @Patch('agencies/members/:id/unfreeze') unfreezeMember(@CurrentUser() u: JwtPayload, @Param('id') id: string) { return this.admin.unfreezeMember(id, u.sub); }
  @Patch('agencies/members/:id/transfer') transferMember(@CurrentUser() u: JwtPayload, @Param('id') id: string, @Body() b: { newAgencyOwnerId: string }) {
    return this.admin.transferMember(id, b.newAgencyOwnerId, u.sub);
  }
  @Get('vendors/attendance') vendorAttendance(@Query('date') date?: string, @Query('agencyOwnerId') agencyOwnerId?: string) {
    return this.admin.vendorAttendance(date, agencyOwnerId);
  }
  // Declared last among GET vendors/* routes deliberately — Nest/Express matches routes
  // in declaration order, so a `:id` wildcard placed before a static path like
  // vendors/city-update-requests would swallow it (id="city-update-requests") instead of
  // ever reaching that handler. Every more-specific GET vendors/... route above this one
  // must stay above it; any new static GET route must also be added above, not below.
  @Get('vendors/:id') vendorDetail(@Param('id') id: string) { return this.admin.getVendorDetail(id); }
  // 3+ segments — never shadowed by the vendors/:id wildcard above (Nest/Express route
  // matching is also segment-count-sensitive), safe to declare in either order.
  @Get('vendors/:id/ledger/export') vendorLedgerExport(@Param('id') id: string) { return this.admin.vendorLedgerForExport(id); }
  @Patch('withdrawals/:id/approve') approveWithdrawal(@CurrentUser() u: JwtPayload, @Param('id') id: string, @Body() b: { note?: string }) {
    return this.admin.approveWithdrawal(id, u.sub, b?.note);
  }
  @Patch('withdrawals/:id/reject') rejectWithdrawal(@CurrentUser() u: JwtPayload, @Param('id') id: string, @Body() b: { note?: string }) {
    return this.admin.rejectWithdrawal(id, u.sub, b?.note);
  }

  @Get('product-vendors') listProductVendors(@Query('status') status?: VendorStatus, @Query('q') q?: string, @Query('limit') limit?: number) {
    return this.admin.listProductVendors({ status, q, limit });
  }
  @Post('product-vendors') createProductVendor(@Body() b: CreateProductVendorDto) {
    return this.admin.createProductVendor(b);
  }
  @Patch('product-vendors/:id') updateProductVendor(@Param('id') id: string, @Body() b: UpdateProductVendorDto) {
    return this.admin.updateProductVendor(id, b);
  }
  @Patch('product-vendors/:id/suspend') suspendProductVendor(@Param('id') id: string) { return this.admin.suspendProductVendor(id); }
  @Patch('product-vendors/:id/activate') activateProductVendor(@Param('id') id: string) { return this.admin.activateProductVendor(id); }
  @Roles(UserRole.SUPER_ADMIN)
  @Delete('product-vendors/:id') deleteProductVendorDirect(@Param('id') id: string) { return this.admin.deleteProductVendorDirect(id); }

  // Delete Requests — regular admins request, only SUPER_ADMIN approves/rejects/lists
  @Post('delete-requests')
  createDeleteRequest(@CurrentUser() u: JwtPayload, @Body() b: { targetType: DeleteTargetType; targetId: string; reason?: string }) {
    return this.admin.createDeleteRequest(u.sub, b.targetType, b.targetId, b.reason);
  }
  @Roles(UserRole.SUPER_ADMIN)
  @Get('delete-requests')
  listDeleteRequests(@Query('status') status?: string) { return this.admin.listDeleteRequests(status); }
  @Roles(UserRole.SUPER_ADMIN)
  @Patch('delete-requests/:id/approve')
  approveDeleteRequest(@Param('id') id: string, @CurrentUser() u: JwtPayload, @Body() b: { reviewNote?: string }) {
    return this.admin.approveDeleteRequest(id, u.sub, b?.reviewNote);
  }
  @Roles(UserRole.SUPER_ADMIN)
  @Patch('delete-requests/:id/reject')
  rejectDeleteRequest(@Param('id') id: string, @CurrentUser() u: JwtPayload, @Body() b: { reviewNote?: string }) {
    return this.admin.rejectDeleteRequest(id, u.sub, b?.reviewNote);
  }

  // Orders
  // Orders — stats + list + management
  @Get('orders/stats') orderStats() { return this.admin.orderStats(); }
  @Get('orders/vendors') orderVendors(@Query('skill') skill?: string, @Query('orderId') orderId?: string) { return this.admin.listActiveVendors(skill, orderId); }
  @Get('orders') listOrders(
    @Query('status') status?: string, @Query('city') city?: string, @Query('q') q?: string,
    @Query('channel') channel?: string, @Query('limit') limit?: number, @Query('offset') offset?: number,
    @Query('stuck') stuck?: string, @Query('invoiceFailed') invoiceFailed?: string,
  ) { return this.admin.listOrders({ status, city, q, channel, limit, offset, stuck: stuck === 'true', invoiceFailed: invoiceFailed === 'true' }); }
  @Post('orders') adminCreateOrder(@Body() b: any) { return this.admin.adminCreateOrder(b); }
  @Get('orders/:id') adminGetOrder(@Param('id') id: string) { return this.admin.adminGetOrder(id); }
  @Patch('orders/:id/status') updateOrderStatus(@CurrentUser() u: JwtPayload, @Param('id') id: string, @Body() b: { status: string; note?: string }) { return this.admin.adminUpdateStatus(id, b.status, b.note, u.sub, u.role); }
  @Patch('orders/:id/note') updateOrderNote(@Param('id') id: string, @Body() b: { note: string }) { return this.admin.adminUpdateNote(id, b.note); }
  @Patch('orders/:id/assign-vendor') assignVendor(@CurrentUser() u: JwtPayload, @Param('id') id: string, @Body() b: { vendorId: string }) { return this.admin.forceAssignVendor(id, b.vendorId, u.sub, u.role); }
  @Patch('orders/:id/cancel') cancelOrder(@CurrentUser() u: JwtPayload, @Param('id') id: string, @Body() b: { reason: string }) { return this.admin.adminCancelOrder(id, b.reason, u.sub, u.role); }
  @Patch('orders/:id/refund') refund(@CurrentUser() u: JwtPayload, @Param('id') id: string, @Body() b: { reason: string }) { return this.admin.refundOrder(id, b.reason, u.sub, u.role); }
  @Roles(UserRole.SUPER_ADMIN)
  @Delete('orders/all') deleteAllOrders(@CurrentUser() u: JwtPayload) { return this.admin.deleteAllOrders(u.sub, u.role); }

  // ─── Phase 5 — product-order shipments / COD settlement / return-inspection queues ───
  @Get('shipments') listShipments(@Query('codSettlementStatus') codSettlementStatus?: string) {
    return this.admin.listShipmentsForAdmin(codSettlementStatus);
  }
  @Post('shipments/:id/cod-settle') codSettle(@CurrentUser() u: JwtPayload, @Param('id') id: string) { return this.admin.codSettle(id, u.sub); }
  @Post('shipments/cod-settle-batch') codSettleBatch(@CurrentUser() u: JwtPayload, @Body() b: { shipmentIds: string[] }) { return this.admin.codSettleBatch(b.shipmentIds, u.sub); }
  @Post('shipments/:id/cod-reconcile') codReconcile(@CurrentUser() u: JwtPayload, @Param('id') id: string) { return this.admin.codReconcile(id, u.sub); }
  @Get('return-shipments') listReturnShipments(@Query('inspectionStatus') inspectionStatus?: string) {
    return this.admin.listReturnShipmentsForAdmin(inspectionStatus);
  }
  @Post('return-shipments/:id/decide') decideReturn(
    @CurrentUser() u: JwtPayload, @Param('id') id: string, @Body() b: { decision: 'ACCEPTED' | 'REJECTED'; notes?: string },
  ) { return this.admin.adminDecideReturn(id, b.decision, u.sub, b.notes); }
  @Post('return-shipments/:id/rto-refund') rtoRefund(
    @CurrentUser() u: JwtPayload, @Param('id') id: string, @Body() b: { notes?: string },
  ) { return this.admin.finalizeRtoRefund(id, u.sub, b?.notes); }

  // ─── Phase 6 — multi-provider reverse logistics + dashboard ───
  @Get('logistics/providers') listLogisticsProviders() { return this.admin.listLogisticsProviders(); }
  @Post('logistics/providers') createLogisticsProvider(@Body() b: any) { return this.admin.createLogisticsProvider(b); }
  @Patch('logistics/providers/:id') updateLogisticsProvider(@Param('id') id: string, @Body() b: any) { return this.admin.updateLogisticsProvider(id, b); }
  @Patch('logistics/providers/:id/toggle') toggleLogisticsProvider(@Param('id') id: string, @Body() b: { isActive: boolean }) {
    return this.admin.toggleLogisticsProvider(id, b.isActive);
  }
  @Get('logistics/stats') logisticsStats() { return this.admin.logisticsStats(); }

  // ─── Phase 6 — warranty claims ───
  @Get('warranty-cases') listWarrantyCases(@Query('status') status?: string) { return this.admin.listWarrantyCasesForAdmin(status); }
  @Post('warranty-cases/:id/decide') decideWarranty(
    @CurrentUser() u: JwtPayload, @Param('id') id: string,
    @Body() b: { decision: 'APPROVED_REPAIR' | 'APPROVED_REPLACEMENT' | 'APPROVED_REFUND' | 'REJECTED'; notes?: string },
  ) { return this.admin.adminDecideWarranty(id, b.decision, u.sub, b.notes); }

  // Cities
  @Get('cities') cities() { return this.admin.listCities(); }
  @Get('cities/stats') citiesStats() { return this.admin.cityStats(); }
  @Post('cities') createCity(@Body() b: any) { return this.admin.createCity(b); }
  // 'bulk' and 'all' must come before ':name' — same path depth, would otherwise be
  // swallowed as a city name (same gotcha as the :slug routes elsewhere in this codebase).
  @Patch('cities/bulk') bulkToggleCities(@Body() b: { cityNames: string[]; isActive: boolean }) {
    return this.admin.bulkToggleCities(b.cityNames, b.isActive);
  }
  @Patch('cities/all') toggleAllCities(@Body() b: { isActive: boolean }) { return this.admin.toggleAllCities(b.isActive); }
  @Patch('cities/:name') updateCity(@Param('name') name: string, @Body() b: any) { return this.admin.updateCity(name, b); }
  @Patch('cities/:name/toggle') toggleCity(@Param('name') name: string, @Body() b: { isActive: boolean }) { return this.admin.toggleCityActive(name, b.isActive); }

  // Service Categories
  @Get('services/categories') allCategories() { return this.admin.listAllCategories(); }
  @Post('services/categories') createCategory(@Body() b: any) { return this.admin.createCategory(b); }
  @Patch('services/categories/bulk') bulkCategories(@Body() b: { ids: string[]; isActive: boolean }) { return this.admin.bulkUpdateCategories(b.ids, { isActive: b.isActive }); }
  @Patch('services/categories/:id') updateCategory(@Param('id') id: string, @Body() b: any) { return this.admin.updateCategory(id, b); }
  @Delete('services/categories/:id') deleteCategory(@Param('id') id: string) { return this.admin.deleteCategory(id); }
  @Delete('services/categories/:id/force') forceDeleteCategory(@Param('id') id: string) { return this.admin.forceDeleteCategory(id); }

  // Sub-Categories
  @Get('services/subcategories') allSubCategories(@Query('categoryId') categoryId?: string) { return this.admin.listSubCategories(categoryId); }
  @Post('services/subcategories') createSubCategory(@Body() b: any) { return this.admin.createSubCategory(b); }
  @Patch('services/subcategories/bulk') bulkSubCategories(@Body() b: { ids: string[]; isActive: boolean }) { return this.admin.bulkUpdateSubCategories(b.ids, { isActive: b.isActive }); }
  @Patch('services/subcategories/:id') updateSubCategory(@Param('id') id: string, @Body() b: any) { return this.admin.updateSubCategory(id, b); }
  @Delete('services/subcategories/:id') deleteSubCategory(@Param('id') id: string) { return this.admin.deleteSubCategory(id); }

  // Services
  @Get('services/export') exportSvcs() { return this.admin.exportServices(); }
  @Get('services') allServices(@Query('categoryId') catId?: string, @Query('q') q?: string, @Query('isActive') ia?: string, @Query('limit') limit?: number, @Query('offset') offset?: number) {
    const isActive = ia === 'true' ? true : ia === 'false' ? false : undefined;
    return this.admin.listAllServices({ categoryId: catId, q, isActive, limit: limit ? +limit : 200, offset: offset ? +offset : 0 });
  }
  @Post('services') createService(@Body() b: any) { return this.admin.createService(b); }
  @Post('services/bulk') bulkServices(@Body() b: { ids: string[]; isActive: boolean }) { return this.admin.bulkUpdateServices(b.ids, { isActive: b.isActive }); }
  @Patch('services/:id') updateService(@Param('id') id: string, @Body() b: any) { return this.admin.updateService(id, b); }
  @Roles(UserRole.SUPER_ADMIN)
  @Delete('services/all') deleteAllServices() { return this.admin.deleteAllServices(); }
  @Roles(UserRole.SUPER_ADMIN)
  @Delete('services/:id') deleteService(@Param('id') id: string) { return this.admin.deleteService(id); }
  @Patch('services/:id/suspend') suspendService(@Param('id') id: string) { return this.admin.suspendService(id); }
  @Get('services/:id/cities') serviceCities(@Param('id') id: string) { return this.admin.listServiceCities(id); }
  @Patch('services/:id/cities/:cityId') upsertServiceCity(@Param('id') sid: string, @Param('cityId') cid: string, @Body() b: { isActive: boolean; customPrice?: number }) {
    return this.admin.upsertServiceCity(sid, cid, b);
  }

  // Service Pricing — per-service/city/tier price sheet (STANDARD tier feeds real
  // checkout pricing, see CitiesService.getServicePrice). Inherits this controller's
  // class-level @UseGuards(JwtAuthGuard, RolesGuard) + @Roles(ADMIN, SUPER_ADMIN) —
  // same authorization already required for every other admin catalog/pricing route.
  @Get('service-pricing') listServicePricing(@Query('q') q?: string) { return this.admin.listServicePricing(q); }
  @Post('service-pricing') createServicePricing(@Body() b: any) { return this.admin.createServicePricing(b); }
  @Patch('service-pricing/:id') updateServicePricing(@Param('id') id: string, @Body() b: any) { return this.admin.updateServicePricing(id, b); }
  @Delete('service-pricing/:id') deleteServicePricing(@Param('id') id: string) { return this.admin.deleteServicePricing(id); }

  // Product Categories
  @Get('product-categories') listProductCats() { return this.admin.listProductCategories(); }
  @Post('product-categories') createProductCat(@Body() b: any) { return this.admin.createProductCategory(b); }
  @Patch('product-categories/:id') updateProductCat(@Param('id') id: string, @Body() b: any) { return this.admin.updateProductCategory(id, b); }
  @Delete('product-categories/:id') deleteProductCat(@Param('id') id: string) { return this.admin.deleteProductCategory(id); }

  // Products
  @Get('products/export') exportProds() { return this.admin.exportProducts(); }
  @Get('products') allProducts(@Query('q') q?: string, @Query('categoryId') catId?: string, @Query('isActive') ia?: string, @Query('lowStock') lowStock?: string, @Query('limit') limit?: number, @Query('offset') offset?: number) {
    const isActive = ia === 'true' ? true : ia === 'false' ? false : undefined;
    return this.admin.adminListProducts({ q, categoryId: catId, isActive, lowStock: lowStock === 'true', limit: limit ? +limit : 100, offset: offset ? +offset : 0 });
  }
  @Post('products') createProduct(@Body() b: any) { return this.admin.adminCreateProduct(b); }
  @Post('products/bulk') bulkProducts(@Body() b: { ids: string[]; isActive: boolean }) { return this.admin.bulkUpdateProducts(b.ids, { isActive: b.isActive }); }
  @Patch('products/:id') updateProduct(@Param('id') id: string, @Body() b: any) { return this.admin.adminUpdateProduct(id, b); }
  @Delete('products/:id') deleteProduct(@Param('id') id: string) { return this.admin.adminDeleteProduct(id); }
  @Get('products/:id/cities') productCities(@Param('id') id: string) { return this.admin.listProductCities(id); }
  @Patch('products/:id/cities/:cityId') upsertProductCity(@Param('id') pid: string, @Param('cityId') cid: string, @Body() b: { isActive: boolean; customPrice?: number; stock?: number }) {
    return this.admin.upsertProductCity(pid, cid, b);
  }

  // AI Content Generation
  @Post('ai/generate') aiGenerate(@Body() b: { type: 'SERVICE' | 'PRODUCT' | 'CATEGORY'; name: string; context?: string }) {
    return this.admin.generateAiContent(b.type, b.name, b.context);
  }
  // Basic tab "AI Generate Service Details" — one AI call, returns text only (nothing saved).
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('ai/service-details') aiServiceDetails(@Body() b: ServiceDetailsAiInput) {
    return this.admin.generateServiceDetails(b);
  }
  @Post('ai/bulk-generate') aiBulkGenerate(@Body() b: { limit?: number }) {
    return this.admin.bulkGenerateAiContent(b.limit);
  }

  // AI Image Generation (categories, sub-categories, services, products, catalog sets).
  // Admin-only via this controller's class-level @Roles; generated images go through the
  // central media pipeline and stay unattached until the admin saves the record with one.
  @Get('ai/image-presets') aiImagePresets() { return this.aiImages.presets(); }

  @Post('ai/image-prompt') aiImagePrompt(@Body() b: AiImageRequest) { return this.aiImages.suggest(b); }

  // Cost control: a hard cap per admin per minute, on top of the service's per-admin
  // single-flight lock and its per-request image limit.
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('ai/image') aiImageGenerate(@CurrentUser() u: JwtPayload, @Body() b: AiImageRequest, @Req() req: any) {
    return this.aiImages.generate(b, { id: u.sub, role: u.role }, requestIp(req));
  }

  // Real-product flow: find candidate photos of the actual product on the web (same Tavily
  // search the seller enrichment uses), then import the chosen one through MediaService so
  // it can be used as an image_to_image reference. Neither charges any wallet.
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('ai/product-photos') aiFindProductPhotos(@CurrentUser() u: JwtPayload, @Body() b: AiImageRequest) {
    return this.aiImages.findProductPhotos(b, { id: u.sub, role: u.role });
  }

  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('ai/product-photos/import') aiImportProductPhoto(@CurrentUser() u: JwtPayload, @Body() b: { url?: string }, @Req() req: any) {
    return this.aiImages.importProductPhoto(b?.url, { id: u.sub, role: u.role }, requestIp(req));
  }

  // Banners (CMS)
  @Get('banners') listBanners() { return this.admin.listBanners(); }
  @Post('banners') createBanner(@Body() b: any) { return this.admin.createBanner(b); }
  @Patch('banners/:id') updateBanner(@Param('id') id: string, @Body() b: any) { return this.admin.updateBanner(id, b); }
  @Delete('banners/:id') deleteBanner(@Param('id') id: string) { return this.admin.deleteBanner(id); }

  // Settings
  @Get('commission-rules') listCommissionRules(
    @Query('scope') scope?: string, @Query('categoryId') categoryId?: string,
    @Query('serviceId') serviceId?: string, @Query('cityId') cityId?: string, @Query('ruleType') ruleType?: string,
  ) { return this.admin.listCommissionRules(scope, categoryId, serviceId, cityId, ruleType); }
  @Post('commission-rules') createCommissionRule(@CurrentUser() u: JwtPayload, @Body() b: any) { return this.admin.createCommissionRule(b, u.sub); }
  @Patch('commission-rules/:id') updateCommissionRule(@CurrentUser() u: JwtPayload, @Param('id') id: string, @Body() b: any) { return this.admin.updateCommissionRule(id, b, u.sub); }
  @Delete('commission-rules/:id') deleteCommissionRule(@CurrentUser() u: JwtPayload, @Param('id') id: string) { return this.admin.deleteCommissionRule(id, u.sub); }
  @Get('commission-rules/preview') previewCommission(
    @Query('serviceId') serviceId: string, @Query('city') city?: string, @Query('amount') amount?: string, @Query('ruleType') ruleType?: string,
  ) { return this.admin.previewCommission(serviceId, city, amount ? Number(amount) : undefined, ruleType); }

  // Phase 7 — Product Fee Rules (commission/marketing/gateway/other for PRODUCT sellers)
  @Get('product-fee-rules') listProductFeeRules(
    @Query('feeType') feeType?: string, @Query('scope') scope?: string,
    @Query('productCategoryId') productCategoryId?: string, @Query('productId') productId?: string,
  ) { return this.admin.listProductFeeRules(feeType, scope, productCategoryId, productId); }
  @Post('product-fee-rules') createProductFeeRule(@Body() b: any) { return this.admin.createProductFeeRule(b); }
  @Patch('product-fee-rules/:id') updateProductFeeRule(@Param('id') id: string, @Body() b: any) { return this.admin.updateProductFeeRule(id, b); }
  @Delete('product-fee-rules/:id') deleteProductFeeRule(@Param('id') id: string) { return this.admin.deleteProductFeeRule(id); }
  @Get('product-fee-rules/preview') previewProductFee(
    @Query('feeType') feeType: string, @Query('productId') productId: string, @Query('amount') amount?: string,
  ) { return this.admin.previewProductFee(feeType, productId, amount ? Number(amount) : undefined); }

  // Phase 8 — Bulk Fee-Rule Upload
  @Post('product-fee-rules/bulk-import/validate') validateBulkFeeRules(@Body() b: { rows: any[] }) { return this.admin.validateProductFeeRuleBulkImport(b.rows || []); }
  @Post('product-fee-rules/bulk-import/confirm') confirmBulkFeeRules(@CurrentUser() u: JwtPayload, @Body() b: { rows: any[] }) { return this.admin.confirmProductFeeRuleBulkImport(b.rows || [], u.sub, u.role); }

  // Phase 7 — Product Seller Earnings / Payouts
  @Get('product-vendor-earnings') listProductVendorEarnings(@Query('q') q?: string) { return this.admin.listProductVendorEarnings(q); }
  @Get('product-vendors/:vendorId/ledger') productVendorLedger(@Param('vendorId') vendorId: string) { return this.admin.productVendorLedger(vendorId); }
  @Post('product-vendor-payouts') recordProductVendorPayout(@CurrentUser() u: JwtPayload, @Body() b: { vendorId: string; amount: number; mode: any; referenceNumber?: string; notes?: string }) {
    return this.admin.recordProductVendorPayout(u.sub, b.vendorId, b.amount, b.mode, b.referenceNumber, b.notes);
  }

  @Get('settings') getSettings(@Query('group') group?: string) { return this.admin.getSettings(group); }
  @Patch('settings/:key') upsertSetting(@Param('key') key: string, @Body() b: { value: string; label?: string; group?: string }) {
    return this.admin.upsertSetting(key, b.value, b.label, b.group);
  }

  // Full stats (replaces stats for dashboard)
  @Get('fullstats') fullStats() { return this.admin.fullStats(); }

  // Newsletters
  @Get('newsletters') newsletters(@Query('q') q?: string, @Query('limit') limit?: number, @Query('offset') offset?: number) {
    return this.admin.listNewsletters({ q, limit: limit ? +limit : 100, offset: offset ? +offset : 0 });
  }
  @Delete('newsletters/:id') deleteNewsletter(@Param('id') id: string) { return this.admin.deleteNewsletter(id); }
  @Get('newsletters/export') exportNewsletters() { return this.admin.exportNewsletters(); }

  // FAQs
  @Get('faqs') faqs(@Query('category') cat?: string) { return this.admin.listFaqs(cat); }
  @Post('faqs') createFaq(@Body() b: any) { return this.admin.createFaq(b); }
  @Patch('faqs/:id') updateFaq(@Param('id') id: string, @Body() b: any) { return this.admin.updateFaq(id, b); }
  @Delete('faqs/:id') deleteFaq(@Param('id') id: string) { return this.admin.deleteFaq(id); }

  // Blogs
  @Get('blogs') blogs(@Query('published') published?: string, @Query('q') q?: string, @Query('limit') limit?: number) {
    const pub = published === 'true' ? true : published === 'false' ? false : undefined;
    return this.admin.listBlogs({ published: pub, q, limit: limit ? +limit : 50 });
  }
  @Post('blogs') createBlog(@Body() b: any) { return this.admin.createBlog(b); }
  @Patch('blogs/:id') updateBlog(@Param('id') id: string, @Body() b: any) { return this.admin.updateBlog(id, b); }
  @Delete('blogs/:id') deleteBlog(@Param('id') id: string) { return this.admin.deleteBlog(id); }

  // Taxes
  @Get('taxes') taxes() { return this.admin.listTaxes(); }
  @Post('taxes') createTax(@CurrentUser() u: JwtPayload, @Body() b: any) { return this.admin.createTax(b, u.sub); }
  @Patch('taxes/:id') updateTax(@CurrentUser() u: JwtPayload, @Param('id') id: string, @Body() b: any) { return this.admin.updateTax(id, b, u.sub); }
  @Delete('taxes/:id') deleteTax(@CurrentUser() u: JwtPayload, @Param('id') id: string) { return this.admin.deleteTax(id, u.sub); }
  @Roles(UserRole.SUPER_ADMIN)
  @Post('taxes/:id/approve') approveTax(@CurrentUser() u: JwtPayload, @Param('id') id: string, @Body() b: { note: string }) { return this.admin.approveTax(id, { sub: u.sub, role: u.role }, b?.note); }
  @Post('pricing/preview') previewPricing(@Body() b: any) { return this.admin.previewPricing(b); }
  @Get('pricing/readiness') pricingReadiness() { return this.admin.pricingReadiness(); }
  @Roles(UserRole.SUPER_ADMIN)
  @Post('pricing/engine') setPricingEngine(@CurrentUser() u: JwtPayload, @Body() b: { enabled: boolean; reason: string }) { return this.admin.setPricingEngine({ sub: u.sub, role: u.role }, b?.enabled === true, b?.reason); }

  // Seasonal Ads
  @Get('ads') ads(@Query('type') type?: string) { return this.admin.listAds(type); }
  @Post('ads') createAd(@Body() b: any) { return this.admin.createAd(b); }
  @Patch('ads/:id') updateAd(@Param('id') id: string, @Body() b: any) { return this.admin.updateAd(id, b); }
  @Delete('ads/:id') deleteAd(@Param('id') id: string) { return this.admin.deleteAd(id); }

  // Staff
  @Get('staff') staff() { return this.admin.listStaff(); }
  @Post('staff') createStaff(@Body() b: any) { return this.admin.createStaff(b); }
  @Patch('staff/:id') updateStaff(@Param('id') id: string, @Body() b: any) { return this.admin.updateStaff(id, b); }
  @Delete('staff/:id') deleteStaff(@Param('id') id: string) { return this.admin.deleteStaff(id); }

  // Reviews
  @Get('reviews') reviews(@Query('q') q?: string, @Query('limit') limit?: number) {
    return this.admin.listReviews({ q, limit: limit ? +limit : 100 });
  }
  @Delete('reviews/:id') deleteReview(@Param('id') id: string) { return this.admin.deleteReview(id); }

  // Coupons
  @Get('coupons') coupons() { return this.admin.listCoupons(); }
  @Post('coupons') createCoupon(@Body() b: any) { return this.admin.createCoupon(b); }
  @Patch('coupons/:id') updateCoupon(@Param('id') id: string, @Body() b: any) { return this.admin.updateCoupon(id, b); }
  @Delete('coupons/:id') deleteCoupon(@Param('id') id: string) { return this.admin.deleteCoupon(id); }

  // Membership plans
  @Get('membership-plans') membershipPlans() { return this.admin.listMembershipPlans(); }
  @Post('membership-plans') createMembershipPlan(@Body() b: any) { return this.admin.createMembershipPlan(b); }
  @Patch('membership-plans/:id') updateMembershipPlan(@Param('id') id: string, @Body() b: any) { return this.admin.updateMembershipPlan(id, b); }

  // CRM Leads (proxy to CRM module data via Prisma)
  @Get('leads') leads(@Query('status') status?: string, @Query('source') source?: string, @Query('q') q?: string, @Query('limit') limit?: number) {
    return this.admin.listLeads({ status, source, q, limit: limit ? +limit : 100 });
  }
  @Get('leads/:id') lead(@Param('id') id: string) { return this.admin.getLead(id); }
  @Patch('leads/:id/status') updateLeadStatus(@Param('id') id: string, @Body() b: { status: string; notes?: string; lostReason?: string }) {
    return this.admin.updateLeadStatus(id, b.status, b.notes, b.lostReason);
  }
  @Patch('leads/:id/assign') assignLead(@Param('id') id: string, @Body() b: { agentId: string }) { return this.admin.assignLead(id, b.agentId); }
  @Delete('leads/:id') deleteLead(@Param('id') id: string) { return this.admin.deleteLead(id); }
  @Get('crm/funnel') crmFunnel() { return this.admin.crmFunnel(); }

  // AMC Plans + Subscriptions
  @Get('amc/plans') amcPlans() { return this.admin.listAmcPlans(); }
  @Post('amc/plans') createAmcPlan(@Body() b: any) { return this.admin.createAmcPlan(b); }
  @Patch('amc/plans/:id') updateAmcPlan(@Param('id') id: string, @Body() b: any) { return this.admin.updateAmcPlan(id, b); }
  @Delete('amc/plans/:id') deleteAmcPlan(@Param('id') id: string) { return this.admin.deleteAmcPlan(id); }
  @Get('amc/subscriptions') amcSubs(@Query('status') status?: string) { return this.admin.listAmcSubscriptions(status); }

  // Invoices
  @Get('invoices') invoiceList(@Query('q') q?: string, @Query('limit') limit?: number) { return this.admin.listInvoices({ q, limit: limit ? +limit : 100 }); }
  @Get('invoices/:id') invoice(@Param('id') id: string) { return this.admin.getInvoice(id); }
  @Post('invoices/:orderId/generate') genInvoice(@Param('orderId') id: string) { return this.admin.generateInvoice(id); }
  @Get('invoices/orders/:orderId/pdf')
  async invoicePdf(@Param('orderId') id: string, @Query('doc') docParam: string = 'CUSTOMER', @Res() res: Response) {
    // ALL = every issued document plus its credit notes, in one PDF.
    const doc = (['CUSTOMER', 'VENDOR', 'REMONT', 'ALL'].includes(docParam) ? docParam : 'CUSTOMER') as 'CUSTOMER' | 'VENDOR' | 'REMONT' | 'ALL';
    const buf = await this.invoices.getPdfBufferAdmin(id, doc);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="invoice-${id}-${doc.toLowerCase()}.pdf"`);
    res.send(buf);
  }

  // Corporate Accounts
  @Get('corporate') corporateList() { return this.admin.listCorporate(); }
  @Get('corporate/:id') corporateOne(@Param('id') id: string) { return this.admin.getCorporate(id); }
  @Patch('corporate/:id') updateCorporate(@Param('id') id: string, @Body() b: any) { return this.admin.updateCorporate(id, b); }

  // Wallet Transactions
  @Get('vendor-earnings') vendorEarnings(@Query('q') q?: string, @Query('payoutStatus') payoutStatus?: string) {
    return this.admin.vendorEarningsSummary(q, payoutStatus);
  }
  @Post('vendor-payouts') vendorPayout(
    @CurrentUser() u: JwtPayload,
    @Body() b: { vendorId: string; amount: number; method: SettlementMode; transactionRef?: string; notes?: string },
  ) {
    return this.admin.vendorPayout(u.sub, b.vendorId, b.amount, b.method, b.transactionRef, b.notes);
  }

  @Get('wallet-transactions') walletTx(
    @Query('userId') userId?: string, @Query('type') type?: string,
    @Query('reason') reason?: string, @Query('limit') limit?: number,
  ) {
    return this.admin.listWalletTransactions({ userId, type, reason, limit: limit ? +limit : 100 });
  }
  @Get('wallet-transactions/export') walletExport() { return this.admin.exportWalletTransactions(); }

  // Service Man Enquiries (vendor registrations = vendor pending)
  @Get('servicemen-enquiries') servicemenEnquiries() { return this.admin.listServicemenEnquiries(); }

  // Dashboard alias
  @Get('dashboard') dashboard() { return this.admin.fullStats(); }

  // Customers CRM
  @Get('customers') customers(
    @Query('q') q?: string, @Query('limit') limit?: number,
    @Query('offset') offset?: number, @Query('cityId') cityId?: string,
  ) { return this.admin.listCustomers({ q, limit: limit ? +limit : 100, offset: offset ? +offset : 0, cityId }); }
  @Get('customers/:id') customerOne(@Param('id') id: string) { return this.admin.getCustomer(id); }

  // Reports
  @Get('reports/sales') reportSales(@Query('from') from?: string, @Query('to') to?: string) {
    return this.admin.salesReport({ from, to });
  }
  @Get('reports/orders') reportOrders(
    @Query('from') from?: string, @Query('to') to?: string,
    @Query('status') status?: string,
  ) { return this.admin.ordersReport({ from, to, status }); }
  @Get('reports/vendors') reportVendors() { return this.admin.vendorReport(); }
  @Get('reports/financial') reportFinancial(@Query('from') from?: string, @Query('to') to?: string) {
    return this.admin.financialReport({ from, to });
  }
  @Get('reports/payments-dashboard') paymentsDashboard(
    @Query('from') from?: string, @Query('to') to?: string, @Query('bucket') bucket?: 'day' | 'week' | 'month',
  ) {
    return this.admin.paymentDashboard({ from, to, bucket });
  }
  @Get('orders/:id/ledger') orderLedger(@Param('id') id: string) { return this.admin.getOrderLedger(id); }
  @Get('partners/:vendorId/ledger') partnerLedger(@Param('vendorId') vendorId: string) { return this.admin.getPartnerLedger(vendorId); }

  // Payment Transactions
  @Get('payments') adminPayments(
    @Query('status') status?: string, @Query('gateway') gateway?: string,
    @Query('limit') limit?: number, @Query('offset') offset?: number,
  ) { return this.admin.listPaymentTransactions({ status, gateway, limit: limit ? +limit : 100, offset: offset ? +offset : 0 }); }
  @Patch('payments/:id/mark-failed') markPaymentFailed(@Param('id') id: string, @Body() b: { reason?: string }) {
    return this.admin.markPaymentFailed(id, b?.reason);
  }

  // Integrations
  // API keys and gateway credentials: Super Admin only (masked on read, audit-logged on change).
  @Roles(UserRole.SUPER_ADMIN) @Get('integrations') getIntegrations() { return this.admin.getIntegrations(); }
  @Roles(UserRole.SUPER_ADMIN) @Patch('integrations/:group')
  updateIntegration(@CurrentUser() u: JwtPayload, @Param('group') group: string, @Body() b: Record<string, string>) {
    return this.admin.updateIntegration(group, b, { sub: u.sub, role: u.role });
  }

  // Review approve
  @Patch('reviews/:id/approve') approveReview(@Param('id') id: string) { return this.admin.approveReview(id); }
}

@Module({
  imports: [PaymentsModule, MasterOrdersModule, SettlementsModule, CitiesModule, PartnerLedgerModule, InvoicesModule, CrmModule, LogisticsModule, ReturnsModule, WarrantyModule, ProductLedgerModule, MediaModule, AiImagesModule, AiLimitsModule],
  controllers: [AdminController],
  providers: [AdminService],
  exports: [AdminService],
})
export class AdminModule {}
