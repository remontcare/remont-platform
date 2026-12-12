import {
  Module, Injectable, Controller, Get, Post, Patch, Body, Param, Query, UseGuards,
  NotFoundException, ForbiddenException, BadRequestException, Logger, Optional, InternalServerErrorException, Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AgencyStatus, Language, MediaEntityType, OrderStatus, UserRole, VendorStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsEnum, IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { PrismaService } from '../../prisma/prisma.module';
import { JwtAuthGuard, RolesGuard, Roles, CurrentUser, JwtPayload, releaseProductStock, isVendorLocationEligible, normalizeSkillKey, writeOrderTimeline, VENDOR_DISPATCHABLE_FULFILLMENT_TYPES, EXTRA_WORK_ITEM_PUBLIC_SELECT, haversineKm, isValidIndiaCoords, LOCATION_STALE_AFTER_MS, isScheduledForLater, loadScheduledDispatchConfig, scheduledReleaseAt, ROUTING_DECISION_SCHEDULED, partnerOfferView, ARRIVAL_RESET_DATA, vendorAllowedForOrder } from '../../common';
import { excludeReviewOrders } from '../../common/review-account';
import { partnerCodeOf } from '../../common/order-view';

// Columns an unclaimed job offer is read with (eligibility + partnerOfferView) — see
// partnerOfferView() for why this is an allowlist.
const OFFER_ORDER_SELECT = {
  id: true, orderNumber: true, status: true, vendorId: true, totalAmount: true, serviceAmount: true, vendorPayout: true,
  createdAt: true, slotStart: true, slotEnd: true,
  service: { select: { name: true, categoryId: true, category: { select: { key: true } } } },
  address: { select: { city: true, area: true, latitude: true, longitude: true } },
  // What was booked per line (snapshot name + chosen options) — no customer data.
  serviceItems: { select: { itemName: true, quantity: true, variantOptions: true, service: { select: { name: true } } } },
} as const;
// Same booked-lines view for an assigned job (list/detail/accept) — names, quantities and the
// customer's chosen options only (e.g. Size: 2BHK), no line prices.
const PARTNER_JOB_LINES = { select: { itemName: true, quantity: true, variantOptions: true, service: { select: { name: true } } } } as const;
import { WhatsappService, WhatsappModule } from '../whatsapp/whatsapp.module';
import { PartnerRegistrationService, PartnerRegistrationModule } from '../partner-registration/partner-registration.module';
import { PartnerLedgerService, PartnerLedgerModule } from '../partner-ledger/partner-ledger.module';
import { ShipmentService, LogisticsModule } from '../logistics/logistics.module';
import { ReturnsService, ReturnsModule } from '../returns/returns.module';
import { RefundsService, RefundsModule } from '../refunds/refunds.module';
import { WarrantyService, WarrantyModule } from '../warranty/warranty.module';
import { MediaModule } from '../media/media.module';
import { MediaService } from '../media/media.service';
import { MEDIA_UPLOAD_THROTTLE } from '../media/media.policy';
import { ReportsModule } from '../reports/reports.module';
import { SellerReportsService, parseFormat, parseSalesFilter, parseStockFilter } from '../reports/seller-reports';
import { assertSafeKycDocument } from '../uploads/kyc-document';
import { snapshotLabel } from '../catalog-variants/variant-rules';
import { Throttle } from '@nestjs/throttler';
import { withoutCustomerOtps } from '../../common/customer-otp';

export class ServiceVendorRegistrationDto {
  @IsString() fullName: string;
  @IsString() baseCity: string;
  @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) skills: string[];
  @IsOptional() @IsString() businessName?: string;
  @IsOptional() @IsBoolean() isAgencyOwner?: boolean;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) serviceRadius?: number;
  @IsOptional() @IsEnum(Language) preferredLanguage?: Language;
}

export class VendorLocationDto {
  @Type(() => Number) @IsNumber() @Min(-90) @Max(90) lat: number;
  @Type(() => Number) @IsNumber() @Min(-180) @Max(180) lng: number;
}

export class VendorOnlineStatusDto {
  @IsBoolean() isOnline: boolean;
}

/** Why the partner gave a job back (optional) — kept on the job's timeline and sent to the CRM. */
export class RejectJobDto {
  @IsOptional() @IsString() @MaxLength(300) reason?: string;
}

export class VendorAttendanceDto {
  @IsOptional() @Type(() => Number) @IsNumber() @Min(-90) @Max(90) lat?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(-180) @Max(180) lng?: number;
}

// Same client-supplied base64 data URL storage approach as PartnerRegistrationService's
// document fields (partner-registration.module.ts) — the client-side size/type check is
// JS-only and trivially bypassed, so magic bytes are re-verified server-side before the
// data URL itself is persisted as the field value.
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const IMAGE_MAGIC_BYTES: Record<string, Buffer> = {
  'image/jpeg': Buffer.from([0xff, 0xd8, 0xff]),
  'image/png': Buffer.from([0x89, 0x50, 0x4e, 0x47]),
};
function validateDataUrl(field: string, value: string, allowedMagicBytes: Record<string, Buffer>, allowedLabel: string): void {
  // Checked first: on a very large string the regex below can overflow the stack instead of failing.
  if (value.length > Math.ceil(MAX_UPLOAD_BYTES * 4 / 3) + 100) throw new BadRequestException(`${field}: file must be under 5MB`);
  const match = /^data:([\w./+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(value);
  if (!match) throw new BadRequestException(`${field}: invalid file — only ${allowedLabel} uploads are allowed`);
  const mime = match[1] === 'image/jpg' ? 'image/jpeg' : match[1];
  const magic = allowedMagicBytes[mime];
  if (!magic) throw new BadRequestException(`${field}: only ${allowedLabel} files are allowed`);
  const buf = Buffer.from(match[2], 'base64');
  if (buf.length > MAX_UPLOAD_BYTES) throw new BadRequestException(`${field}: file must be under 5MB`);
  if (!buf.subarray(0, magic.length).equals(magic)) {
    throw new BadRequestException(`${field}: file content does not match its declared type — upload rejected`);
  }
}
function validatePhotoDataUrl(value: string): void {
  validateDataUrl('photoBase64', value, IMAGE_MAGIC_BYTES, 'JPG or PNG');
}
// Document types are free-form on the partner web portal (it prompts for e.g. POLICE_CERT),
// so the format is validated rather than a fixed list. This also guarantees `type` is a plain
// string before it reaches a Prisma `where` (an object there would act as a query operator).
const DOCUMENT_TYPE_PATTERN = /^[A-Z][A-Z0-9_]{1,39}$/;

// ─── Service Vendor ───
@Injectable()
export class ServiceVendorsService {
  constructor(
    private prisma: PrismaService,
    private wa: WhatsappService,
    private events: EventEmitter2,
    private ledger: PartnerLedgerService,
    @Optional() private media?: MediaService,
  ) {}

  async register(userId: string, data: ServiceVendorRegistrationDto) {
    // Agency ownership is only a registration declaration. Approval and routing-priority
    // fields are never copied from a vendor-controlled request.
    const skills = Array.from(new Set(data.skills.map(normalizeSkillKey).filter(Boolean)));
    if (!skills.length) throw new BadRequestException('At least one valid skill is required');
    const existing = await this.prisma.serviceVendor.findUnique({ where: { userId } });

    // Matching integrity: dispatch matches skills against ServiceCategory keys and baseCity
    // against the order's city, so a typo here silently means "never offered a job". New
    // values must therefore be a real active category / served city. Values the partner
    // already has are always accepted (existing records and re-submits keep working), and
    // an unconfigured catalog/city table never blocks onboarding.
    const newSkills = skills.filter((s) => !(existing?.skills ?? []).includes(s));
    if (newSkills.length) {
      const categories = await this.activeRows(() => this.prisma.serviceCategory.findMany({ where: { isActive: true }, select: { key: true } }));
      if (categories.length) {
        const known = new Set(categories.map((c: { key: string }) => normalizeSkillKey(c.key)));
        if (newSkills.some((s) => !known.has(s))) {
          throw new BadRequestException('Choose your skill from the list of Remont services.');
        }
      }
    }
    let baseCity = data.baseCity.trim();
    if (!baseCity) throw new BadRequestException('City is required');
    const cityChanging = !existing || (existing.status !== 'ACTIVE' && baseCity.toLowerCase() !== (existing.baseCity || '').toLowerCase());
    if (cityChanging) {
      const cities = await this.activeRows(() => this.prisma.city.findMany({ where: { isActive: true }, select: { name: true } }));
      if (cities.length) {
        const match = cities.find((c: { name: string }) => c.name.toLowerCase() === baseCity.toLowerCase());
        if (!match) throw new BadRequestException('Choose your city from the list of cities Remont serves.');
        baseCity = match.name; // canonical spelling — what dispatch compares against
      }
    }
    const safeData = {
      fullName: data.fullName.trim(),
      skills,
      ...(data.businessName !== undefined ? { businessName: data.businessName.trim() } : {}),
      ...(data.isAgencyOwner !== undefined ? { isAgencyOwner: data.isAgencyOwner } : {}),
      ...(data.serviceRadius !== undefined ? { serviceRadius: data.serviceRadius } : {}),
      ...(data.preferredLanguage !== undefined ? { preferredLanguage: data.preferredLanguage } : {}),
    };
    // Base Hold starts at the platform default on first registration only — never
    // overwritten on a later profile-edit upsert, so an admin's per-vendor adjustment sticks.
    const baseHoldAmount = await this.ledger.getBaseHoldDefault();
    // baseCity is only ever written directly here for a brand-new registration or while
    // still pending approval. Once a vendor is ACTIVE, this upsert must never silently
    // change it — a city change directly affects job-assignment eligibility, so it must
    // go through requestCityUpdate() (VendorCityUpdateRequest) + admin approval instead.
    const cityWrite = !existing || existing.status !== 'ACTIVE' ? { baseCity } : {};
    return this.prisma.serviceVendor.upsert({
      where: { userId },
      create: { userId, baseHoldAmount, baseCity, ...safeData },
      update: { ...safeData, ...cityWrite },
    });
  }

  /** Reference-table read for registration validation; an unavailable table reads as empty. */
  private async activeRows(read: () => Promise<any[]>): Promise<any[]> {
    try {
      return (await read()) ?? [];
    } catch {
      return [];
    }
  }

  async requestCityUpdate(userId: string, data: { requestedCity: string; reason?: string }) {
    const vendor = await this.prisma.serviceVendor.findUnique({ where: { userId } });
    if (!vendor) throw new NotFoundException('Vendor profile not found');
    if (!data.requestedCity?.trim()) throw new BadRequestException('requestedCity is required');
    const request = await this.prisma.vendorCityUpdateRequest.create({
      data: {
        vendorId: vendor.id,
        requestedCity: data.requestedCity.trim(),
        reason: data.reason?.trim() || undefined,
      },
    });
    return { status: request.status, createdAt: request.createdAt };
  }

  async myCityUpdateRequests(userId: string) {
    const vendor = await this.prisma.serviceVendor.findUnique({ where: { userId } });
    if (!vendor) throw new NotFoundException('Vendor profile not found');
    return this.prisma.vendorCityUpdateRequest.findMany({
      where: { vendorId: vendor.id },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });
  }

  async profile(userId: string) {
    const v = await this.prisma.serviceVendor.findUnique({
      where: { userId },
      include: {
        documents: true,
        issuedInventory: { include: { product: true } },
        // Recent customer reviews — the `reviews` relation already existed on
        // ServiceVendor but wasn't included here, so a partner's own profile call never
        // surfaced them even though ReviewsService already computes `rating` from them.
        reviews: { take: 10, orderBy: { createdAt: 'desc' }, include: { user: { select: { name: true } } } },
      },
    });
    if (!v) throw new NotFoundException('Vendor profile not found');
    return { ...v, partnerCode: partnerCodeOf(v.id) };
  }

  // The request contract stays `{ photoBase64 }` (the partner web portal and app both send
  // it), but the base64 is no longer what gets stored: it goes through the central media
  // pipeline (ClamAV, re-encode, Cloudinary) and only the Cloudinary URL is saved.
  async updatePhoto(userId: string, photoBase64: string) {
    validatePhotoDataUrl(photoBase64);
    const vendor = await this.prisma.serviceVendor.findUnique({ where: { userId } });
    if (!vendor) throw new NotFoundException('Vendor profile not found');
    if (!this.media) throw new InternalServerErrorException('Media storage is not available');
    const actor = { id: userId, role: UserRole.SERVICE_VENDOR };
    const media = await this.media.ingestDataUrl(photoBase64, {
      originalName: 'profile-photo', entityType: MediaEntityType.PARTNER_PROFILE, entityId: vendor.id, actor,
    });
    const photoUrl = media.variants?.card ?? media.deliveryUrl!; // 600px — plenty for an avatar
    const updated = await this.prisma.serviceVendor.update({
      where: { id: vendor.id },
      data: { photoUrl },
    });
    await this.media.linkByUrls({ entityType: MediaEntityType.PARTNER_PROFILE, entityId: vendor.id, urls: [photoUrl], actor });
    return updated;
  }

  async upsertDocument(userId: string, type: string, imageBase64: string) {
    if (typeof type !== 'string' || !DOCUMENT_TYPE_PATTERN.test(type)) {
      throw new BadRequestException('type: invalid document type');
    }
    // Real signature + image decode + ClamAV, the same primitives every other upload uses.
    // KYC stays a private data URL, never a public Cloudinary URL (see uploads/kyc-document.ts).
    await assertSafeKycDocument('imageBase64', imageBase64);
    const vendor = await this.prisma.serviceVendor.findUnique({ where: { userId } });
    if (!vendor) throw new NotFoundException('Vendor profile not found');
    const existing = await this.prisma.vendorDocument.findFirst({ where: { vendorId: vendor.id, type } });
    if (existing) {
      return this.prisma.vendorDocument.update({
        where: { id: existing.id },
        data: { url: imageBase64, verified: false },
      });
    }
    return this.prisma.vendorDocument.create({
      data: { vendorId: vendor.id, type, url: imageBase64, verified: false },
    });
  }

  async requestBankUpdate(userId: string, data: { accountName: string; accountNumber: string; ifsc: string }) {
    const vendor = await this.prisma.serviceVendor.findUnique({ where: { userId } });
    if (!vendor) throw new NotFoundException('Vendor profile not found');
    if (!data.accountName?.trim() || !data.accountNumber?.trim() || !data.ifsc?.trim()) {
      throw new BadRequestException('accountName, accountNumber, and ifsc are all required');
    }
    const request = await this.prisma.vendorBankUpdateRequest.create({
      data: {
        vendorId: vendor.id,
        accountName: data.accountName.trim(),
        accountNumber: data.accountNumber.trim(),
        ifsc: data.ifsc.trim(),
      },
    });
    return { status: request.status, createdAt: request.createdAt };
  }

  async updateLocation(userId: string, lat: number, lng: number) {
    const vendor = await this.requireActiveVendor(userId);
    return this.prisma.serviceVendor.update({
      where: { id: vendor.id },
      data: { currentLatitude: lat, currentLongitude: lng, lastLocationUpdate: new Date(), isOnline: true },
      select: { id: true, isOnline: true },
    });
  }

  async setOnlineStatus(userId: string, isOnline: boolean) {
    const vendor = await this.requireActiveVendor(userId);
    return this.prisma.serviceVendor.update({ where: { id: vendor.id }, data: { isOnline } });
  }

  private async requireActiveVendor(userId: string) {
    const vendor = await this.prisma.serviceVendor.findUnique({ where: { userId } });
    if (!vendor) throw new NotFoundException('Vendor profile not found');
    if (vendor.status !== VendorStatus.ACTIVE) {
      throw new ForbiddenException('Your vendor account is not active');
    }
    if (vendor.memberStatus === 'FROZEN') {
      throw new ForbiddenException('Your account is frozen — contact your agency or Remont support');
    }
    return vendor;
  }

  // Mirrors the availableJobs() where-clause gate (dispatchAttempts >= 1, fulfillmentType
  // in the VENDOR_DISPATCHABLE_FULFILLMENT_TYPES allowlist) for the single-order accept path.
  private isReleasedForVendorDispatch(order: any): boolean {
    return order.dispatchAttempts >= 1 && VENDOR_DISPATCHABLE_FULFILLMENT_TYPES.includes(order.service?.fulfillmentType);
  }

  private isEligibleForOrder(vendor: any, order: any) {
    const rawSkill = order.service?.category?.key;
    // Same normalization DispatchService.dispatch() applies — ServiceCategory.key is stored
    // in whatever case an admin typed it, while vendor.skills is always normalizeSkillKey()-
    // normalized. Comparing them raw meant a vendor could never actually be eligible for
    // any order by category, regardless of city/GPS.
    const skill = rawSkill ? normalizeSkillKey(rawSkill) : null;
    if (!skill || !vendor.skills.includes(skill)) return false;
    // In-house jobs only for Remont's technicians; marketplace jobs only for external partners whose GST
    // registration matches the price the customer was quoted (the category's partner GST profile).
    if (!vendorAllowedForOrder(order, vendor)) return false;
    // Shared with DispatchService's own fallback and AdminService.listActiveVendors (manual
    // assignment) — see isVendorLocationEligible's own comment for why this must be one
    // function instead of three independently-drifting copies.
    return isVendorLocationEligible(vendor, order);
  }

  // Phase 2 — minimal daily attendance. `date` is always normalized to midnight so the
  // (vendorId, date) unique constraint upserts the same row across multiple check-ins/outs
  // in a day, same "one row per day" idiom @db.Date columns are meant for.
  private todayDate() {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d;
  }

  // Plausibility bound, not a real anti-spoofing system (that needs device attestation) —
  // rejects the cheap case of a malformed/off-the-map coordinate (e.g. 0,0 from a stubbed
  // location API) while still allowing a legitimate vendor working anywhere in India.
  private isPlausibleIndianCoordinate(lat?: number, lng?: number): boolean {
    if (lat == null || lng == null) return true;
    return Number.isFinite(lat) && Number.isFinite(lng) && lat >= 6 && lat <= 38 && lng >= 68 && lng <= 98;
  }

  async checkIn(userId: string, lat?: number, lng?: number) {
    const v = await this.prisma.serviceVendor.findUnique({ where: { userId } });
    if (!v) throw new NotFoundException();
    if (!this.isPlausibleIndianCoordinate(lat, lng)) {
      throw new BadRequestException('Location looks invalid — please enable GPS and try again');
    }
    const date = this.todayDate();
    // One check-in per (vendor, date): a second call must not silently overwrite the first
    // check-in's timestamp/location, which is exactly what the previous upsert did.
    const existing = await this.prisma.vendorAttendance.findUnique({ where: { vendorId_date: { vendorId: v.id, date } } });
    if (existing?.checkInAt) {
      throw new BadRequestException('You have already checked in today');
    }
    return this.prisma.vendorAttendance.upsert({
      where: { vendorId_date: { vendorId: v.id, date } },
      create: { vendorId: v.id, date, checkInAt: new Date(), checkInLat: lat, checkInLng: lng },
      update: { checkInAt: new Date(), checkInLat: lat, checkInLng: lng },
    });
  }

  async checkOut(userId: string) {
    const v = await this.prisma.serviceVendor.findUnique({ where: { userId } });
    if (!v) throw new NotFoundException();
    const date = this.todayDate();
    const existing = await this.prisma.vendorAttendance.findUnique({ where: { vendorId_date: { vendorId: v.id, date } } });
    if (!existing?.checkInAt) {
      throw new BadRequestException('You must check in before checking out');
    }
    if (existing.checkOutAt) {
      throw new BadRequestException('You have already checked out today');
    }
    return this.prisma.vendorAttendance.update({
      where: { vendorId_date: { vendorId: v.id, date } },
      data: { checkOutAt: new Date() },
    });
  }

  async earnings(userId: string) {
    const v = await this.prisma.serviceVendor.findUnique({ where: { userId } });
    if (!v) throw new NotFoundException();
    const sod = new Date(); sod.setHours(0, 0, 0, 0);
    const som = new Date(); som.setDate(1); som.setHours(0, 0, 0, 0);
    const [today, month] = await Promise.all([
      this.prisma.order.aggregate({
        where: { vendorId: v.id, status: 'COMPLETED', completedAt: { gte: sod } },
        _sum: { vendorPayout: true }, _count: true,
      }),
      this.prisma.order.aggregate({
        where: { vendorId: v.id, status: 'COMPLETED', completedAt: { gte: som } },
        _sum: { vendorPayout: true }, _count: true,
      }),
    ]);
    return {
      today: { earnings: today._sum.vendorPayout || 0, jobs: today._count },
      thisMonth: { earnings: month._sum.vendorPayout || 0, jobs: month._count },
      lifetime: { amount: v.totalEarnings, pending: v.pendingPayout },
    };
  }

  async myJobs(userId: string, status?: string) {
    const v = await this.prisma.serviceVendor.findUnique({ where: { userId } });
    if (!v) throw new NotFoundException();
    if (status && !Object.values(OrderStatus).includes(status as OrderStatus)) {
      throw new BadRequestException('Invalid order status');
    }
    return this.prisma.order.findMany({
      // A Service Partner's job list must never include a product-only order — vendorId
      // is a plain FK with no type constraint, so if one ever got set on a product order
      // (e.g. an admin mistake — this happened in production, see forceAssignVendor's
      // guard), this stays the last line of defense against surfacing it here.
      where: { vendorId: v.id, serviceId: { not: null }, ...(status ? { status: status as OrderStatus } : {}) },
      include: {
        customer: { select: { name: true, phone: true } },
        service: true, address: true, extraWorkItems: { select: EXTRA_WORK_ITEM_PUBLIC_SELECT },
        serviceItems: PARTNER_JOB_LINES,
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }

  async availableJobs(userId: string) {
    const v = await this.requireActiveVendor(userId);

    // Same category-matching rule as DispatchService's WhatsApp push, so what a vendor
    // sees when they manually check is never a superset of what they'd be notified for.
    // Two extra gates keep this a *released-for-vendor* list, not "every unassigned order":
    //  - dispatchAttempts >= 1: DispatchService only stamps this once it has actually
    //    rung a wave of candidates, so an order isn't pull-visible a moment before it's
    //    push-visible. Doubles as the "stuck/released" gate — same field the admin
    //    stuck-orders queue (AdminService.listOrders `stuck` filter) keys off.
    //  - fulfillmentType in VENDOR_DISPATCHABLE_FULFILLMENT_TYPES (an allowlist, not a
    //    PROJECT/ADMIN_TEAM blocklist — see that constant's comment in common/index.ts):
    //    RoutingService.route() already never calls dispatch() for a non-dispatchable
    //    type, so dispatchAttempts alone would already exclude them; this is
    //    belt-and-suspenders against a future routing/dispatch change leaking one through,
    //    and stays safe-by-default if a new in-house-only fulfillment type is added later.
    // Bug found via a live production test: this DB-level `category: { key: { in: v.skills } } }`
    // filter compared ServiceCategory.key RAW (however an admin typed it, e.g. lowercase
    // "waterproofing") against v.skills (always normalizeSkillKey()-normalized, e.g.
    // "WATERPROOFING") — a case-sensitive match that could never succeed, silently hiding
    // every available job from every vendor regardless of city/GPS. isEligibleForOrder()
    // below already does this same skill check correctly (normalized on both sides) — the
    // DB query now only applies the cheap, unambiguous filters and leaves category+location
    // eligibility entirely to that one authoritative function, so this can never drift out
    // of sync with it again.
    const orders = await this.prisma.order.findMany({
      where: {
        vendorId: null,
        // PENDING_PAYMENT orders are not a job offer. Confirmed COD orders remain
        // eligible, because their lifecycle status is CONFIRMED.
        status: OrderStatus.CONFIRMED,
        dispatchAttempts: { gte: 1 },
        service: { fulfillmentType: { in: VENDOR_DISPATCHABLE_FULFILLMENT_TYPES } },
        ...excludeReviewOrders(),
      },
      // Only what eligibility + partnerOfferView() need — never the whole Order row.
      // Coordinates are read for eligibility/distance only and are not returned.
      select: OFFER_ORDER_SELECT,
      orderBy: { createdAt: 'asc' },
      // Raised from 50 now that category is no longer filtered at the DB level — without
      // headroom here, a busy multi-category order queue could push this vendor's own
      // matching order out of the fetched page before the in-app skill check ever sees it.
      take: 200,
    });

    const cfg = await loadScheduledDispatchConfig(this.prisma);
    return orders
      // Belt-and-braces for future-dated orders dispatched before the release window existed.
      .filter((o) => !isScheduledForLater(o.slotStart, cfg))
      .filter((o) => this.isEligibleForOrder(v, o))
      .slice(0, 20)
      // distanceKm: computed per request from the vendor's latest GPS fix — never stored, so
      // it always reflects where the technician is now. Null without a fresh fix/coordinates.
      .map((o) => partnerOfferView(o, { distanceKm: this.distanceKmFromVendor(v, o.address) }));
  }

  /**
   * Read-only preview of future scheduled jobs this vendor could be offered once their
   * dispatch window opens (RoutingService holds them as routingDecision 'SCHEDULED').
   * Accepting stays impossible until release: acceptJob() requires dispatchAttempts >= 1.
   * No distance — the technician's location on the service day isn't known yet.
   */
  async upcomingScheduledJobs(userId: string) {
    const v = await this.requireActiveVendor(userId);
    const orders = await this.prisma.order.findMany({
      where: {
        vendorId: null,
        status: OrderStatus.CONFIRMED,
        dispatchAttempts: 0,
        routingDecision: ROUTING_DECISION_SCHEDULED,
        slotStart: { gt: new Date() },
        service: { fulfillmentType: { in: VENDOR_DISPATCHABLE_FULFILLMENT_TYPES } },
        ...excludeReviewOrders(),
      },
      select: OFFER_ORDER_SELECT,
      orderBy: { slotStart: 'asc' },
      take: 200,
    });
    const cfg = await loadScheduledDispatchConfig(this.prisma);
    return orders
      // Skill must match; location is checked against the base city as well as the current
      // fix, since where the technician is right now says little about the service day.
      .filter((o) => this.isEligibleForOrder(v, o) || this.isSkillAndBaseCityMatch(v, o))
      .slice(0, 20)
      .map((o) => partnerOfferView(o, { releaseAt: o.slotStart ? scheduledReleaseAt(o.slotStart, cfg) : null }));
  }

  private isSkillAndBaseCityMatch(vendor: any, order: any): boolean {
    const rawSkill = order.service?.category?.key;
    const skill = rawSkill ? normalizeSkillKey(rawSkill) : null;
    if (!skill || !vendor.skills.includes(skill)) return false;
    const city = order.address?.city;
    return !!city && !!vendor.baseCity && city.toLowerCase() === vendor.baseCity.toLowerCase();
  }

  private distanceKmFromVendor(vendor: any, address: { latitude?: number | null; longitude?: number | null } | null): number | null {
    const fresh = vendor.currentLatitude != null && vendor.currentLongitude != null && vendor.lastLocationUpdate != null &&
      Date.now() - new Date(vendor.lastLocationUpdate).getTime() < LOCATION_STALE_AFTER_MS;
    if (!fresh || !isValidIndiaCoords(address?.latitude, address?.longitude)) return null;
    return Math.round(haversineKm(vendor.currentLatitude, vendor.currentLongitude, address!.latitude!, address!.longitude!) * 10) / 10;
  }

  async acceptJob(userId: string, orderId: string) {
    const v = await this.requireActiveVendor(userId);
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { service: { include: { category: { select: { key: true } } } }, address: true },
    });
    if (!order) throw new NotFoundException();
    if (order.vendorId || order.status !== OrderStatus.CONFIRMED) {
      throw new BadRequestException('This job is no longer available');
    }
    // Server-side mirror of availableJobs()'s visibility gate — enforced here too so a
    // vendor can't claim an unreleased or in-house-planned order just by guessing/reusing
    // an orderId, independent of whatever the client actually listed.
    if (!this.isReleasedForVendorDispatch(order)) {
      throw new ForbiddenException('This job is not available to your vendor account');
    }
    if (isScheduledForLater(order.slotStart, await loadScheduledDispatchConfig(this.prisma))) {
      throw new BadRequestException('This scheduled job opens for acceptance closer to its service date');
    }
    if (!this.isEligibleForOrder(v, order)) {
      throw new ForbiddenException('This job is not available to your vendor account');
    }

    // Resolved before the transaction — reading a SiteSetting doesn't need to be part of
    // the atomic claim, only the debit itself does.
    // Lead cost is a partner's advance against commission — never charged to Remont's own staff.
    const leadCostAmount = v.staffType === 'IN_HOUSE' ? 0 : await this.ledger.getLeadCostAmount();

    // This conditional update is the claim lock: only one concurrent request can change
    // an unassigned confirmed order to VENDOR_ASSIGNED. The Lead Cost debit rides in the
    // same transaction so a vendor is never charged for a claim that didn't actually win.
    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.order.updateMany({
        where: { id: orderId, vendorId: null, status: OrderStatus.CONFIRMED, ...excludeReviewOrders() },
        data: { vendorId: v.id, status: 'VENDOR_ASSIGNED' },
      });
      if (claimed.count !== 1) {
        throw new BadRequestException('This job was just assigned to another vendor');
      }
      if (leadCostAmount > 0) {
        await tx.order.update({ where: { id: orderId }, data: { leadCostAmount } });
        await this.ledger.postLeadCost(tx, v.id, orderId, leadCostAmount);
        await tx.serviceVendor.update({ where: { id: v.id }, data: { pendingPayout: { decrement: leadCostAmount } } });
      }
    });
    const updated = await this.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { customer: true, address: true, service: true, serviceItems: PARTNER_JOB_LINES },
    });
    await writeOrderTimeline(this.prisma, { orderId, status: 'VENDOR_ASSIGNED', actorId: v.id, actorRole: UserRole.SERVICE_VENDOR });
    await this.wa.sendJobAssigned(v.userId, updated);
    // Stops the ring/retry/WhatsApp-fallback sweep for this order on every other
    // candidate who was also offered it — see job-ring-policy.service.ts.
    this.events.emit('job.offer.resolved', { orderId });
    return updated;
  }

  async rejectJob(userId: string, orderId: string, reason?: string) {
    const v = await this.prisma.serviceVendor.findUnique({ where: { userId } });
    if (!v) throw new NotFoundException();
    const order = await this.prisma.order.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundException();
    if (order.vendorId !== v.id) throw new ForbiddenException();
    if (order.status !== 'VENDOR_ASSIGNED') {
      throw new BadRequestException('Cannot reject job in its current state');
    }

    const released = await this.prisma.order.update({
      where: { id: orderId },
      // The next partner must record their own arrival — never inherit this partner's.
      data: { vendorId: null, status: 'CONFIRMED', ...ARRIVAL_RESET_DATA },
    });
    // A record of every give-back (who + why): the CRM shows it and makes a "reassign" task, so the
    // job is not silently left without a partner. Never blocks the release itself.
    await writeOrderTimeline(this.prisma, {
      orderId, status: 'PARTNER_REJECTED', note: (reason || '').trim().slice(0, 300) || undefined,
      actorId: v.id, actorRole: UserRole.SERVICE_VENDOR,
    }).catch(() => undefined);
    return released;
  }

  // NOTE: job status transitions (en-route/verify-otp/complete) and extra-work items are
  // handled by OrdersService/ExtraWorkService in orders.module.ts instead of here — those
  // versions include the real side effects (WhatsApp start-OTP, customer approval + order
  // total recalculation, invoice generation, vendor earnings/wallet updates) that a generic
  // status-PATCH here would not. Removed a duplicate updateJobStatus()/addExtraWork() pair
  // that lived here unused by any frontend, to avoid two endpoints doing the same job with
  // different (and here, incomplete) business logic.

  async getJobDetail(userId: string, orderId: string) {
    const v = await this.requireActiveVendor(userId);
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        customer: { select: { name: true, phone: true } },
        service: true, address: true, extraWorkItems: { select: EXTRA_WORK_ITEM_PUBLIC_SELECT },
        serviceItems: PARTNER_JOB_LINES,
      },
    });
    if (!order) throw new NotFoundException();
    if (order.vendorId !== v.id) throw new ForbiddenException('This job is not assigned to you');
    // Same defense-in-depth as myJobs() — a product-only order is never a Service
    // Partner's job, no matter how vendorId ended up set on it.
    if (!order.serviceId) throw new ForbiddenException('This job is not assigned to you');
    return order;
  }
}

@ApiTags('Vendors')
@ApiBearerAuth() @UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.SERVICE_VENDOR)
@Controller('vendors/service')
export class ServiceVendorsController {
  constructor(private vs: ServiceVendorsService) {}
  @Post('register') reg(@CurrentUser() u: JwtPayload, @Body() b: ServiceVendorRegistrationDto) { return this.vs.register(u.sub, b); }
  @Get('me') me(@CurrentUser() u: JwtPayload) { return this.vs.profile(u.sub); }
  @Throttle(MEDIA_UPLOAD_THROTTLE)
  @Patch('me/photo') photo(@CurrentUser() u: JwtPayload, @Body() b: { photoBase64: string }) { return this.vs.updatePhoto(u.sub, b.photoBase64); }
  @Throttle(MEDIA_UPLOAD_THROTTLE)
  @Post('me/documents') doc(@CurrentUser() u: JwtPayload, @Body() b: { type: string; imageBase64: string }) { return this.vs.upsertDocument(u.sub, b.type, b.imageBase64); }
  @Post('me/bank-update-request') bankReq(@CurrentUser() u: JwtPayload, @Body() b: { accountName: string; accountNumber: string; ifsc: string }) { return this.vs.requestBankUpdate(u.sub, b); }
  @Post('me/city-update-request') cityReq(@CurrentUser() u: JwtPayload, @Body() b: { requestedCity: string; reason?: string }) { return this.vs.requestCityUpdate(u.sub, b); }
  @Get('me/city-update-requests') cityReqs(@CurrentUser() u: JwtPayload) { return this.vs.myCityUpdateRequests(u.sub); }
  @Patch('me/location') loc(@CurrentUser() u: JwtPayload, @Body() b: VendorLocationDto) { return this.vs.updateLocation(u.sub, b.lat, b.lng); }
  @Patch('me/status') status(@CurrentUser() u: JwtPayload, @Body() b: VendorOnlineStatusDto) { return this.vs.setOnlineStatus(u.sub, b.isOnline); }
  @Patch('me/attendance/check-in') checkIn(@CurrentUser() u: JwtPayload, @Body() b: VendorAttendanceDto) { return this.vs.checkIn(u.sub, b?.lat, b?.lng); }
  @Patch('me/attendance/check-out') checkOut(@CurrentUser() u: JwtPayload) { return this.vs.checkOut(u.sub); }
  @Get('me/earnings') earn(@CurrentUser() u: JwtPayload) { return this.vs.earnings(u.sub); }
  @Get('me/jobs') jobs(@CurrentUser() u: JwtPayload, @Query('status') s?: string) { return this.vs.myJobs(u.sub, s).then(withoutCustomerOtps); }
  @Get('me/available-jobs') availJobs(@CurrentUser() u: JwtPayload) { return this.vs.availableJobs(u.sub).then(withoutCustomerOtps); }
  @Get('me/upcoming-scheduled-jobs') upcomingScheduled(@CurrentUser() u: JwtPayload) { return this.vs.upcomingScheduledJobs(u.sub).then(withoutCustomerOtps); }
  @Get('me/jobs/:orderId') jobDetail(@CurrentUser() u: JwtPayload, @Param('orderId') id: string) { return this.vs.getJobDetail(u.sub, id).then(withoutCustomerOtps); }
  @Post('me/jobs/:orderId/accept') accept(@CurrentUser() u: JwtPayload, @Param('orderId') id: string) { return this.vs.acceptJob(u.sub, id).then(withoutCustomerOtps); }
  @Post('me/jobs/:orderId/reject') reject(@CurrentUser() u: JwtPayload, @Param('orderId') id: string, @Body() b?: RejectJobDto) { return this.vs.rejectJob(u.sub, id, b?.reason).then(withoutCustomerOtps); }
}

// ─── Product Vendor ───
// Phase 5 — explicit adjacency for the seller-side product-fulfillment stage, same idiom as
// DeliveryController's SHIPMENT_STATUS_NEXT. AWAITING_SELLER can move to either terminal
// accept or reject; everything after that is a straight line.
const FULFILLMENT_STAGE_NEXT: Record<string, string[]> = {
  AWAITING_SELLER: ['SELLER_ACCEPTED', 'SELLER_REJECTED'],
  SELLER_ACCEPTED: ['PROCESSING'],
  PROCESSING: ['READY_FOR_PICKUP'],
  READY_FOR_PICKUP: [],
  SELLER_REJECTED: [],
  HANDED_TO_LOGISTICS: [],
};

// The only ProductVendor fields a seller may change about themselves via
// POST /vendors/product/register — the delivery-eligibility inputs that seller.html's and the
// app's "Store settings" send. Everything else on the row (bank details, GST/PAN, payout
// totals, status, userId, e-invoice flag) is set by onboarding/admin/ledger flows only;
// passing the raw body through previously let a seller rewrite any of them, including their
// payout bank account, with no admin review. Unknown/invalid fields are ignored, not errors.
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
export function pickSellerSelfEditableFields(data: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!data || typeof data !== 'object') return out;
  for (const k of ['isOpen', 'offersInstantDelivery', 'offersSameDayDelivery'] as const) {
    if (typeof data[k] === 'boolean') out[k] = data[k];
  }
  for (const k of ['operatingHoursOpen', 'operatingHoursClose'] as const) {
    if (data[k] === null || data[k] === '') out[k] = null;
    else if (typeof data[k] === 'string' && HHMM.test(data[k])) out[k] = data[k];
    else if (data[k] !== undefined) throw new BadRequestException(`${k} must be in HH:MM format`);
  }
  if (data.processingTimeMinutes !== undefined) {
    const n = Number(data.processingTimeMinutes);
    if (!Number.isInteger(n) || n < 0 || n > 7 * 24 * 60) throw new BadRequestException('processingTimeMinutes must be a whole number of minutes');
    out.processingTimeMinutes = n;
  }
  return out;
}

@Injectable()
export class ProductVendorsService {
  private readonly logger = new Logger(ProductVendorsService.name);
  constructor(
    private prisma: PrismaService,
    private shipments: ShipmentService,
    private returns: ReturnsService,
    private refunds: RefundsService,
    private warranty: WarrantyService,
  ) {}

  private async requireVendor(userId: string) {
    const v = await this.prisma.productVendor.findUnique({ where: { userId } });
    if (!v) throw new NotFoundException('Seller profile not found');
    return v;
  }

  /** The caller's own seller profile (reports scope every query to its id). */
  requireOwnVendor(userId: string) { return this.requireVendor(userId); }

  // Server-side ownership check — never trust a bare orderId from the client alone, mirrors
  // myOrders()'s own product.vendorId scoping.
  private async assertOwnsOrder(vendorId: string, orderId: string) {
    const item = await this.prisma.orderItem.findFirst({ where: { orderId, product: { vendorId }, order: excludeReviewOrders() } });
    if (!item) throw new ForbiddenException('This order does not contain any of your products');
  }

  // Conditional updateMany is the claim lock (same idiom as ServiceVendorsService.acceptJob's
  // atomic status flip) — two concurrent requests, or a stage-skip, can never both succeed.
  private async claimStageTransition(orderId: string, fromStage: string, data: Record<string, any>) {
    if (!FULFILLMENT_STAGE_NEXT[fromStage]?.includes(data.productFulfillmentStage)) {
      throw new BadRequestException(`Cannot move from ${fromStage} to ${data.productFulfillmentStage}`);
    }
    const claimed = await this.prisma.order.updateMany({
      where: { id: orderId, productFulfillmentStage: fromStage as any },
      data: { ...data, productFulfillmentAt: new Date() },
    });
    if (claimed.count !== 1) throw new BadRequestException(`This order is not currently in the ${fromStage} stage`);
  }

  async acceptOrder(userId: string, orderId: string) {
    const v = await this.requireVendor(userId);
    await this.assertOwnsOrder(v.id, orderId);
    await this.claimStageTransition(orderId, 'AWAITING_SELLER', { productFulfillmentStage: 'SELLER_ACCEPTED' });
    await writeOrderTimeline(this.prisma, { orderId, status: 'SELLER_ACCEPTED', actorId: userId, actorRole: UserRole.PRODUCT_VENDOR });
    return this.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
  }

  // Edge case #16 "Seller rejects order": the customer already paid, so a rejection auto-
  // triggers a full refund via the EXISTING RefundsService pipeline (reused unmodified) rather
  // than leaving a paid order stuck. Best-effort: a rejection is still recorded even if the
  // order somehow has nothing to refund (e.g. a COD order not yet marked paid).
  async rejectOrder(userId: string, orderId: string, reason?: string) {
    const v = await this.requireVendor(userId);
    await this.assertOwnsOrder(v.id, orderId);
    await this.claimStageTransition(orderId, 'AWAITING_SELLER', { productFulfillmentStage: 'SELLER_REJECTED', sellerRejectionReason: reason });
    await writeOrderTimeline(this.prisma, { orderId, status: 'SELLER_REJECTED', note: reason, actorId: userId, actorRole: UserRole.PRODUCT_VENDOR });

    const order = await this.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    // The rejected units are no longer committed to this order — back to inventory (once). If the
    // seller rejected because the item is really out of stock, they correct the count in Inventory.
    if (order.stockReservedAt && !order.stockReleasedAt) await this.prisma.$transaction((tx) => releaseProductStock(tx, order));
    if (['PAID', 'PARTIAL'].includes(order.paymentStatus) && Number(order.totalAmount) > 0) {
      try {
        const rr = await this.refunds.raise(order.customerId, orderId, undefined, `Seller rejected the order${reason ? `: ${reason}` : ''}`, []);
        await this.refunds.decide('SYSTEM', rr.id, 'WALLET_CREDIT', { approvedAmount: Number(order.totalAmount), adminNotes: 'Seller rejected order — auto refund' });
      } catch (e: any) {
        this.logger.warn(`Auto-refund on seller rejection failed for order ${orderId}: ${e?.message}`);
      }
    }
    return order;
  }

  async markProcessing(userId: string, orderId: string) {
    const v = await this.requireVendor(userId);
    await this.assertOwnsOrder(v.id, orderId);
    await this.claimStageTransition(orderId, 'SELLER_ACCEPTED', { productFulfillmentStage: 'PROCESSING' });
    await writeOrderTimeline(this.prisma, { orderId, status: 'ORDER_PROCESSING', actorId: userId, actorRole: UserRole.PRODUCT_VENDOR });
    return this.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
  }

  async markReadyForPickup(userId: string, orderId: string) {
    const v = await this.requireVendor(userId);
    await this.assertOwnsOrder(v.id, orderId);
    await this.claimStageTransition(orderId, 'PROCESSING', { productFulfillmentStage: 'READY_FOR_PICKUP' });
    await writeOrderTimeline(this.prisma, { orderId, status: 'READY_FOR_PICKUP', actorId: userId, actorRole: UserRole.PRODUCT_VENDOR });
    // Best-effort, same restraint as every other Shipment side effect in this codebase — never
    // allowed to fail or roll back the stage transition that already succeeded above.
    await this.shipments.createShipmentForOrder(orderId).catch(() => {});
    return this.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
  }

  async listIncomingReturns(userId: string) {
    const v = await this.requireVendor(userId);
    return this.returns.listIncomingReturnsForVendor(v.id);
  }

  // Phase 6 — renamed from inspectReturn(): the seller no longer finalizes anything here, only
  // records a RECOMMENDATION. Only AdminService.adminDecideReturn() may call
  // ReturnsService.finalize() now — see recordSellerRecommendation()'s doc comment.
  async recommendReturn(userId: string, returnShipmentId: string, decision: 'ACCEPTED' | 'REJECTED', notes?: string) {
    const v = await this.requireVendor(userId);
    const rs = await this.prisma.returnShipment.findUnique({
      where: { id: returnShipmentId },
      include: { order: { include: { items: { include: { product: true } } } } },
    });
    if (!rs) throw new NotFoundException();
    if (!rs.order.items.some((i) => i.product.vendorId === v.id)) {
      throw new ForbiddenException('This return does not belong to your products');
    }
    await this.returns.recordSellerRecommendation(returnShipmentId, decision, userId, notes);
    return this.prisma.returnShipment.findUniqueOrThrow({ where: { id: returnShipmentId } });
  }

  async listIncomingWarrantyCases(userId: string) {
    const v = await this.requireVendor(userId);
    return this.warranty.listIncomingForVendor(v.id);
  }

  async recommendWarranty(userId: string, warrantyCaseId: string, decision: 'APPROVED_REPAIR' | 'APPROVED_REPLACEMENT' | 'APPROVED_REFUND' | 'REJECTED', notes?: string) {
    const v = await this.requireVendor(userId);
    const wc = await this.prisma.warrantyCase.findUnique({ where: { id: warrantyCaseId } });
    if (!wc) throw new NotFoundException();
    // A case with no product (e.g. a service warranty) has no seller — it must not be
    // reviewable by any seller just because there is no product to check ownership against.
    const product = wc.productId ? await this.prisma.product.findUnique({ where: { id: wc.productId } }) : null;
    if (!product || product.vendorId !== v.id) throw new ForbiddenException('This warranty case does not belong to your products');
    await this.warranty.recordSellerRecommendation(warrantyCaseId, decision, userId, notes);
    return this.prisma.warrantyCase.findUniqueOrThrow({ where: { id: warrantyCaseId } });
  }

  // Update-only: a ProductVendor row is created exclusively by
  // SellerRegistrationService._activateSeller() once an admin approves a seller-registration
  // application. This endpoint must never create one — a PRODUCT_VENDOR-role JWT is
  // self-obtainable via /auth/send-otp+verify-otp (SELF_SIGNUP_ROLES), so an upsert here would
  // let anyone activate a full seller account with mobile+OTP alone, bypassing the entire
  // application/document/admin-approval flow.
  async register(userId: string, data: any) {
    const existing = await this.prisma.productVendor.findUnique({ where: { userId } });
    if (!existing) {
      throw new NotFoundException('No approved seller profile found — apply via seller-register.html and wait for admin approval before editing your profile');
    }
    return this.prisma.productVendor.update({ where: { userId }, data: pickSellerSelfEditableFields(data) });
  }

  async profile(userId: string) {
    const v = await this.prisma.productVendor.findUnique({
      where: { userId },
      include: { products: { take: 50, orderBy: { createdAt: 'desc' } } },
    });
    if (!v) throw new NotFoundException();
    return v;
  }

  async dashboard(userId: string) {
    const v = await this.prisma.productVendor.findUnique({ where: { userId } });
    if (!v) throw new NotFoundException();
    // Same today/month/lifetime pattern as ServiceVendorsService.earnings() above — bucketed
    // by createdAt rather than completedAt since product orders don't reliably set
    // completedAt (there's no dedicated product-fulfillment lifecycle yet, unlike services).
    // Sales are counted once payment is confirmed (paymentStatus PAID), not only once the
    // order reaches status COMPLETED — a paid, in-progress order is real revenue to the
    // seller, not zero, and gating on COMPLETED under-counted it (QA P0.3 fix). Cancelled or
    // refunded orders are excluded even if they were briefly PAID before the refund.
    const soldWhere = { paymentStatus: 'PAID' as const, status: { notIn: [OrderStatus.CANCELLED, OrderStatus.REFUNDED] } };
    const sod = new Date(); sod.setHours(0, 0, 0, 0);
    const som = new Date(); som.setDate(1); som.setHours(0, 0, 0, 0);
    const [total, orders, revenue, todayRevenue, monthRevenue, lowStock] = await Promise.all([
      this.prisma.product.count({ where: { vendorId: v.id } }),
      this.prisma.orderItem.count({ where: { product: { vendorId: v.id } } }),
      this.prisma.orderItem.aggregate({
        where: { product: { vendorId: v.id }, order: soldWhere },
        _sum: { totalPrice: true },
      }),
      this.prisma.orderItem.aggregate({
        where: { product: { vendorId: v.id }, order: { ...soldWhere, createdAt: { gte: sod } } },
        _sum: { totalPrice: true },
      }),
      this.prisma.orderItem.aggregate({
        where: { product: { vendorId: v.id }, order: { ...soldWhere, createdAt: { gte: som } } },
        _sum: { totalPrice: true },
      }),
      this.prisma.product.count({ where: { vendorId: v.id, stock: { lte: 5 } } }),
    ]);
    return {
      totalProducts: total, totalOrders: orders,
      totalRevenue: revenue._sum.totalPrice || 0,
      todayRevenue: todayRevenue._sum.totalPrice || 0,
      monthRevenue: monthRevenue._sum.totalPrice || 0,
      lowStockCount: lowStock, rating: v.rating,
    };
  }

  // Orders containing this seller's products — scoped at the query layer (product.vendorId),
  // never exposes another seller's order items. Grouped by parent order since an order can
  // also carry a service booking or another seller's products in the same checkout.
  async myOrders(userId: string) {
    const v = await this.prisma.productVendor.findUnique({ where: { userId } });
    if (!v) throw new NotFoundException();

    const items = await this.prisma.orderItem.findMany({
      // Play review demo orders are never shown to a seller.
      where: { product: { vendorId: v.id }, order: excludeReviewOrders() },
      include: {
        product: { select: { name: true, images: true } },
        order: {
          select: {
            id: true, orderNumber: true, status: true, paymentStatus: true, createdAt: true,
            productFulfillmentStage: true, sellerRejectionReason: true,
            customer: { select: { name: true, phone: true } },
            address: { select: { fullAddress: true, city: true, pincode: true } },
            masterOrder: { select: { masterOrderNumber: true } },
          },
        },
      },
      orderBy: { order: { createdAt: 'desc' } },
      take: 200,
    });

    const byOrder = new Map<string, any>();
    for (const item of items) {
      if (!byOrder.has(item.order.id)) {
        byOrder.set(item.order.id, { ...item.order, items: [] });
      }
      byOrder.get(item.order.id).items.push({
        id: item.id,
        // What was ordered (snapshot name + chosen options); older lines have no snapshot.
        productName: item.itemName || item.product.name,
        variant: snapshotLabel(item.variantOptions) || null,
        productImage: item.product.images?.[0] || null,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        totalPrice: item.totalPrice,
      });
    }
    return Array.from(byOrder.values());
  }

  // Single-order detail for the seller order-detail view (QA P0.4) — same product.vendorId
  // ownership scoping as myOrders() above, plus the fields a summary card doesn't need:
  // payment mode, the full order-level totals breakdown, the OrderTimeline audit trail, and
  // whether an invoice already exists (frontend generates one on demand if not).
  async orderDetail(userId: string, orderId: string) {
    const v = await this.prisma.productVendor.findUnique({ where: { userId } });
    if (!v) throw new NotFoundException();

    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true, orderNumber: true, status: true, paymentStatus: true, paymentMethod: true, createdAt: true,
        productFulfillmentStage: true, sellerRejectionReason: true,
        subtotal: true, couponDiscount: true, gstAmount: true, deliveryCharge: true, walletUsed: true, totalAmount: true,
        customer: { select: { name: true, phone: true } },
        address: { select: { fullAddress: true, city: true, pincode: true } },
        masterOrder: { select: { masterOrderNumber: true } },
        invoice: { select: { id: true, invoiceNumber: true } },
        items: {
          include: { product: { select: { name: true, images: true, vendorId: true } } },
        },
      },
    });
    if (!order) throw new NotFoundException();

    // Ownership check — only this seller's own line items are ever returned/considered
    // (mirrors the query-layer scoping myOrders() uses, since this is a direct-by-id lookup
    // an order.findUnique alone can't scope the way findMany's `where` did there).
    const myItems = order.items.filter((it) => it.product.vendorId === v.id);
    if (!myItems.length) throw new NotFoundException();

    const timeline = await this.prisma.orderTimeline.findMany({
      where: { orderId }, orderBy: { createdAt: 'asc' },
      select: { status: true, note: true, actorRole: true, createdAt: true },
    });

    const { invoice, ...orderRest } = order;
    return {
      ...orderRest,
      items: myItems.map((it) => ({
        id: it.id, productName: it.itemName || it.product.name, variant: snapshotLabel(it.variantOptions) || null, productImage: it.product.images?.[0] || null,
        quantity: it.quantity, unitPrice: it.unitPrice, totalPrice: it.totalPrice,
      })),
      hasInvoice: !!invoice,
      invoiceNumber: invoice?.invoiceNumber || null,
      timeline,
    };
  }

  // Phase 7 — seller-facing Payouts screen. Read-only; every write to totalEarnings/
  // pendingPayout/the ledger itself happens in ProductLedgerService (settlement, hold
  // release, reversal) or AdminService.recordProductVendorPayout() (manual payout).
  async payoutsSummary(userId: string) {
    const v = await this.requireVendor(userId);
    const heldAgg = await this.prisma.productVendorHold.aggregate({
      where: { vendorId: v.id, status: 'HELD' },
      _sum: { remaining: true },
    });
    return {
      totalEarnings: v.totalEarnings,
      pendingPayout: v.pendingPayout,
      heldForReturnWindow: heldAgg._sum.remaining || 0,
      bankAccountHolder: v.bankAccountHolder, bankName: v.bankName,
      bankAccountNumber: v.bankAccountNumber, bankIfsc: v.bankIfsc, upiId: v.upiId,
    };
  }

  async ledgerHistory(userId: string, limit = 100) {
    const v = await this.requireVendor(userId);
    return this.prisma.productVendorLedgerEntry.findMany({ where: { vendorId: v.id }, orderBy: { createdAt: 'desc' }, take: limit });
  }

  async settlementHistory(userId: string, limit = 50) {
    const v = await this.requireVendor(userId);
    return this.prisma.productVendorSettlement.findMany({ where: { vendorId: v.id }, orderBy: { paidAt: 'desc' }, take: limit });
  }

  // Phase 8 (H-08) — a seller previously had no way to see their own TCS withholdings or
  // credit notes at all (both are Phase 6/7 additions with no seller-facing read surface
  // yet). Reuses requireVendor() (the SAME ownership check every other me/* endpoint in
  // this class already uses) — a seller can never see another seller's TCS, and
  // creditNoteHistory joins through order.items.vendorId so it can never return a credit
  // note for an order this seller didn't sell on.
  async tcsHistory(userId: string, limit = 100) {
    const v = await this.requireVendor(userId);
    return this.prisma.tcsRecord.findMany({ where: { sellerId: v.id }, orderBy: { createdAt: 'desc' }, take: limit });
  }

  async creditNoteHistory(userId: string, limit = 100) {
    const v = await this.requireVendor(userId);
    // CreditNote.orderId is a loose reference (no Prisma relation to Order — see its schema
    // comment), so ownership is resolved via the seller's own orders first, same two-step
    // pattern already used elsewhere in this codebase for loose-reference joins.
    const myOrders = await this.prisma.order.findMany({ where: { items: { some: { vendorId: v.id } } }, select: { id: true } });
    if (!myOrders.length) return [];
    return this.prisma.creditNote.findMany({
      where: { orderId: { in: myOrders.map((o) => o.id) } },
      orderBy: { issuedAt: 'desc' },
      take: limit,
    });
  }
}

@ApiTags('Vendors')
@ApiBearerAuth() @UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.PRODUCT_VENDOR)
@Controller('vendors/product')
export class ProductVendorsController {
  constructor(private pv: ProductVendorsService, private reports: SellerReportsService) {}

  // ─── Sales & stock reports — always this seller's own data: the vendorId is resolved from
  // the JWT here and any vendorId in the query string is ignored. ───
  @Get('me/reports/sales')
  async salesReport(@CurrentUser() u: JwtPayload, @Query() q: Record<string, string>, @Res() res: Response) {
    const format = parseFormat(q.format);
    const v = await this.pv.requireOwnVendor(u.sub);
    const report = await this.reports.salesReport({ ...parseSalesFilter(q), vendorId: v.id }, 'SELLER');
    return this.reports.send(res, 'sales', format, 'SELLER', report, 'sales-report');
  }

  @Get('me/reports/stock')
  async stockReport(@CurrentUser() u: JwtPayload, @Query() q: Record<string, string>, @Res() res: Response) {
    const format = parseFormat(q.format);
    const v = await this.pv.requireOwnVendor(u.sub);
    const report = await this.reports.stockReport({ ...parseStockFilter(q), vendorId: v.id }, 'SELLER');
    return this.reports.send(res, 'stock', format, 'SELLER', report, 'stock-report');
  }

  @Post('register') reg(@CurrentUser() u: JwtPayload, @Body() b: any) { return this.pv.register(u.sub, b); }
  @Get('me') me(@CurrentUser() u: JwtPayload) { return this.pv.profile(u.sub); }
  @Get('me/dashboard') dash(@CurrentUser() u: JwtPayload) { return this.pv.dashboard(u.sub); }
  @Get('me/orders') orders(@CurrentUser() u: JwtPayload) { return this.pv.myOrders(u.sub); }
  @Get('me/orders/:orderId') orderDetail(@CurrentUser() u: JwtPayload, @Param('orderId') id: string) { return this.pv.orderDetail(u.sub, id); }

  // ─── Phase 7 — Payouts screen ───
  @Get('me/payouts/summary') payoutsSummary(@CurrentUser() u: JwtPayload) { return this.pv.payoutsSummary(u.sub); }
  @Get('me/payouts/ledger') payoutsLedger(@CurrentUser() u: JwtPayload) { return this.pv.ledgerHistory(u.sub); }
  @Get('me/payouts/settlements') payoutsSettlements(@CurrentUser() u: JwtPayload) { return this.pv.settlementHistory(u.sub); }

  // ─── Phase 8 (H-08) — seller's own tax/compliance documents ───
  @Get('me/tax/tcs') myTcs(@CurrentUser() u: JwtPayload) { return this.pv.tcsHistory(u.sub); }
  @Get('me/tax/credit-notes') myCreditNotes(@CurrentUser() u: JwtPayload) { return this.pv.creditNoteHistory(u.sub); }

  // ─── Phase 5 — product-order fulfillment lifecycle ───
  @Post('me/orders/:orderId/accept') acceptOrder(@CurrentUser() u: JwtPayload, @Param('orderId') id: string) { return this.pv.acceptOrder(u.sub, id); }
  @Post('me/orders/:orderId/reject') rejectOrder(@CurrentUser() u: JwtPayload, @Param('orderId') id: string, @Body() b: { reason?: string }) { return this.pv.rejectOrder(u.sub, id, b?.reason); }
  @Post('me/orders/:orderId/processing') markProcessing(@CurrentUser() u: JwtPayload, @Param('orderId') id: string) { return this.pv.markProcessing(u.sub, id); }
  @Post('me/orders/:orderId/ready-for-pickup') markReady(@CurrentUser() u: JwtPayload, @Param('orderId') id: string) { return this.pv.markReadyForPickup(u.sub, id); }

  // ─── Phase 5/6 — incoming returns: seller RECOMMENDS, admin decides (route path unchanged) ───
  @Get('me/returns') myReturns(@CurrentUser() u: JwtPayload) { return this.pv.listIncomingReturns(u.sub); }
  @Post('me/returns/:id/inspect') recommendReturn(
    @CurrentUser() u: JwtPayload, @Param('id') id: string, @Body() b: { decision: 'ACCEPTED' | 'REJECTED'; notes?: string },
  ) { return this.pv.recommendReturn(u.sub, id, b.decision, b.notes); }

  // ─── Phase 6 — incoming warranty claims: seller recommends, admin decides ───
  @Get('me/warranty-cases') myWarrantyCases(@CurrentUser() u: JwtPayload) { return this.pv.listIncomingWarrantyCases(u.sub); }
  @Post('me/warranty-cases/:id/recommend') recommendWarranty(
    @CurrentUser() u: JwtPayload, @Param('id') id: string,
    @Body() b: { decision: 'APPROVED_REPAIR' | 'APPROVED_REPLACEMENT' | 'APPROVED_REFUND' | 'REJECTED'; notes?: string },
  ) { return this.pv.recommendWarranty(u.sub, id, b.decision, b.notes); }
}

// ─── Phase 2: Agency Partner Management (owner-side self-service) ───
// Admin-side agency/member controls (approve/suspend/freeze/transfer) live in
// admin.module.ts next to the equivalent vendor-lifecycle methods; this is only
// what an agency owner does for their own team.
@Injectable()
export class AgencyService {
  constructor(
    private prisma: PrismaService,
    private registrations: PartnerRegistrationService,
    private ledger: PartnerLedgerService,
  ) {}

  private async resolveOwner(userId: string) {
    const v = await this.prisma.serviceVendor.findUnique({ where: { userId } });
    if (!v) throw new NotFoundException('Partner profile not found');
    if (!v.isAgencyOwner) throw new ForbiddenException('Only agency accounts can manage a team');
    return v;
  }

  async inviteMember(userId: string, phone: string, fullName?: string, skills?: string[]) {
    const owner = await this.resolveOwner(userId);
    return this.registrations.inviteAgencyMember(owner.id, phone, fullName, skills);
  }

  async listMembers(userId: string) {
    const owner = await this.resolveOwner(userId);
    return this.prisma.serviceVendor.findMany({
      where: { agencyOwnerId: owner.id },
      select: {
        id: true, fullName: true, skills: true, baseCity: true, rating: true,
        completedJobs: true, memberStatus: true, isOnline: true, createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  // Stage G — one aggregate endpoint, same "Promise.all of counts/aggregates, spread into
  // one object" idiom as AdminService.globalStats()/fullStats().
  async dashboard(userId: string) {
    const owner = await this.resolveOwner(userId);
    const members = await this.prisma.serviceVendor.findMany({
      where: { agencyOwnerId: owner.id },
      select: { id: true, fullName: true, totalEarnings: true, pendingPayout: true, completedJobs: true, rating: true, memberStatus: true },
    });
    const allIds = [owner.id, ...members.map((m) => m.id)];

    const [totalJobs, completedJobs, pendingJobs, revenueAgg, availableBalance, settlementHistory, withdrawalHistory] = await Promise.all([
      this.prisma.order.count({ where: { vendorId: { in: allIds } } }),
      this.prisma.order.count({ where: { vendorId: { in: allIds }, status: 'COMPLETED' } }),
      this.prisma.order.count({ where: { vendorId: { in: allIds }, status: { in: ['VENDOR_ASSIGNED', 'VENDOR_EN_ROUTE', 'STARTED', 'IN_PROGRESS', 'EXTRA_WORK_ADDED'] as any[] } } }),
      this.prisma.order.aggregate({ where: { vendorId: { in: allIds }, status: 'COMPLETED' }, _sum: { totalAmount: true } }),
      this.ledger.availableBalance(owner.id),
      this.prisma.partnerSettlement.findMany({ where: { vendorId: { in: allIds } }, orderBy: { paidAt: 'desc' }, take: 100 }),
      this.prisma.withdrawalRequest.findMany({ where: { vendorId: owner.id }, orderBy: { createdAt: 'desc' }, take: 50 }),
    ]);

    return {
      jobs: { total: totalJobs, completed: completedJobs, pending: pendingJobs },
      activeMemberCount: members.filter((m) => m.memberStatus === 'ACTIVE').length,
      totalMemberCount: members.length,
      revenue: revenueAgg._sum.totalAmount || 0,
      availableBalance,
      perMemberEarnings: members.map((m) => ({
        vendorId: m.id, fullName: m.fullName, totalEarnings: m.totalEarnings,
        pendingPayout: m.pendingPayout, completedJobs: m.completedJobs, rating: m.rating, memberStatus: m.memberStatus,
      })),
      settlementHistory,
      withdrawalHistory,
    };
  }

  async attendance(userId: string, dateStr?: string) {
    const owner = await this.resolveOwner(userId);
    const date = dateStr ? new Date(dateStr) : new Date();
    if (isNaN(date.getTime())) throw new BadRequestException('Invalid date');
    date.setHours(0, 0, 0, 0);
    const members = await this.prisma.serviceVendor.findMany({ where: { agencyOwnerId: owner.id }, select: { id: true } });
    const vendorIds = [owner.id, ...members.map((m) => m.id)];
    return this.prisma.vendorAttendance.findMany({
      where: { vendorId: { in: vendorIds }, date },
      include: { vendor: { select: { fullName: true } } },
    });
  }
}

@ApiTags('Vendors')
@ApiBearerAuth() @UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.SERVICE_VENDOR)
@Controller('vendors/agency')
export class AgencyController {
  constructor(private agency: AgencyService) {}
  @Post('invite-member') invite(@CurrentUser() u: JwtPayload, @Body() b: { phone: string; fullName?: string; skills?: string[] }) {
    return this.agency.inviteMember(u.sub, b.phone, b.fullName, b.skills);
  }
  @Get('members') members(@CurrentUser() u: JwtPayload) { return this.agency.listMembers(u.sub); }
  @Get('attendance') attendance(@CurrentUser() u: JwtPayload, @Query('date') date?: string) { return this.agency.attendance(u.sub, date); }
  @Get('dashboard') dashboard(@CurrentUser() u: JwtPayload) { return this.agency.dashboard(u.sub); }
}

@Module({
  imports: [WhatsappModule, PartnerRegistrationModule, PartnerLedgerModule, LogisticsModule, ReturnsModule, RefundsModule, WarrantyModule, MediaModule, ReportsModule],
  controllers: [ServiceVendorsController, ProductVendorsController, AgencyController],
  providers: [ServiceVendorsService, ProductVendorsService, AgencyService],
  exports: [ServiceVendorsService, ProductVendorsService],
})
export class VendorsModule {}
