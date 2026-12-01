import { Module, Injectable, Controller, Get, Post, Body, Param, Query, UseGuards, NotFoundException, ForbiddenException, BadRequestException, ConflictException, Res, Logger } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { Response } from 'express';
import { PrismaService } from '../../prisma/prisma.module';
import {
  JwtAuthGuard, CurrentUser, JwtPayload,
  buildInvoiceBreakdown, resolveBillingTransactionType, buildTaxRateResolver, getBillingCompanyConfig,
  stateFromGstin, PLATFORM_FEE_DEFAULT_RATE, PLATFORM_FEE_DEFAULT_SAC, distributeInvoiceDiscount, buildServiceTaxResolver,
  nextInvoiceDocumentNumber, isValidGstinFormat, logAudit, Roles, RolesGuard,
  type BillingLineInput, type BillingTransactionTypeValue, EXTRA_WORK_ITEM_PUBLIC_SELECT,
} from '../../common';
import { UNIT_TYPES } from '../../common/quantity';
import { renderInvoiceBundlePdf, buildInvoiceViewModel, type InvoiceDocKind, type InvoicePdfPage, type InvoicePaymentInfo } from './invoice-pdf';

export type InvoicePdfRequest = InvoiceDocKind | 'ALL';
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

// Order statuses on which a (permanent, immutable) tax invoice may be issued. Anything else —
// unpaid, cancelled, refunded, or a value outside OrderStatus — is refused.
const INVOICEABLE_ORDER_STATUSES = new Set([
  'CONFIRMED', 'VENDOR_ASSIGNED', 'VENDOR_EN_ROUTE', 'STARTED', 'IN_PROGRESS', 'EXTRA_WORK_ADDED', 'COMPLETED', 'INVOICED', 'CLOSED',
]);
// A product order is a sale only once its seller has accepted it.
const INVOICEABLE_FULFILLMENT_STAGES = new Set(['SELLER_ACCEPTED', 'PROCESSING', 'READY_FOR_PICKUP', 'HANDED_TO_LOGISTICS']);

/**
 * Throws a business error unless a NEW invoice may be issued for this order. Checked by
 * generateForOrder() for every caller (customer/seller endpoint, admin, auto-on-completion)
 * — only after its existing-invoice short-circuit, so an already-issued invoice stays
 * downloadable whatever happens to the order later.
 */
export function assertInvoiceEligible(order: { status?: string | null; productFulfillmentStage?: string | null }) {
  const status = String(order.status ?? '');
  const stage = order.productFulfillmentStage;
  if (stage === 'SELLER_REJECTED') throw new BadRequestException('Invoice not allowed: this order was rejected by the seller');
  if (stage === 'AWAITING_SELLER') throw new BadRequestException('Invoice not allowed: this order has not been accepted by the seller yet');
  if (status === 'PENDING_PAYMENT') throw new BadRequestException('Invoice not allowed: this order is still pending payment');
  if (status === 'CANCELLED' || status === 'REFUNDED') throw new BadRequestException(`Invoice not allowed: this order is ${status.toLowerCase()}`);
  if (!INVOICEABLE_ORDER_STATUSES.has(status)) throw new BadRequestException(`Invoice not allowed for order status "${status || 'unknown'}"`);
  if (stage != null && !INVOICEABLE_FULFILLMENT_STAGES.has(stage)) throw new BadRequestException(`Invoice not allowed for fulfilment stage "${stage}"`);
}

@Injectable()
export class InvoicesService {
  private readonly logger = new Logger(InvoicesService.name);
  constructor(private prisma: PrismaService) {}

  /**
   * The single entry point for turning an Order into an Invoice row — every caller
   * (customer-facing generate endpoint, OrdersService.autoGenerateInvoice on completion,
   * AdminService's auto + manual "Generate Invoice" paths) goes through this one method.
   * Replaces four call sites that used to each carry their own copy of the GST math (one
   * of which, the admin manual-generate endpoint, didn't even share code with the other
   * three) — see backend/src/common/billing-engine.ts for the actual calculation engine.
   */
  async generateForOrder(orderId: string) {
    const existing = await this.prisma.invoice.findUnique({ where: { orderId } });
    if (existing) return existing;

    const order = await this.loadOrderForBilling(orderId);
    assertInvoiceEligible(order);
    const { breakdown, transactionType, hasVendorDoc, hasRemontDoc, section95, taxReviewRequired } = await this.computeInvoice(order);

    // Phase 5 (C-07/C-08/L-01) — BEGIN TRANSACTION -> atomic per-series counter -> CREATE
    // -> COMMIT, all in one DB transaction: if invoice.create() fails, the counter
    // increment(s) above roll back with it, so a failed generation never burns/reuses a
    // number. CUSTOMER's number is always allocated (every transaction type has a
    // customer-facing page); VENDOR/REMONT are legally distinct documents (different
    // issuer/recipient — C-08) and only get their own number when that page actually
    // exists for this order, so an order with no partner line or no Remont commission
    // never wastes a sequence slot on a document that was never issued.
    let invoice;
    try {
      invoice = await this.prisma.$transaction(async (tx) => {
        const customerDocumentNumber = await nextInvoiceDocumentNumber(tx, 'CUSTOMER_TAX_INVOICE');
        const vendorDocumentNumber = hasVendorDoc ? await nextInvoiceDocumentNumber(tx, 'PARTNER_SETTLEMENT_INVOICE') : null;
        const remontDocumentNumber = hasRemontDoc ? await nextInvoiceDocumentNumber(tx, 'PLATFORM_FEE_INVOICE') : null;
        return tx.invoice.create({
          data: { orderId, ...breakdown, section95, taxReviewRequired, invoiceNumber: customerDocumentNumber, vendorDocumentNumber, remontDocumentNumber },
        });
      });
    } catch (e: any) {
      // A concurrent call issued this order's invoice first (unique orderId): its transaction —
      // and the numbers it took — rolled back, so the one issued invoice is returned instead.
      if (e?.code === 'P2002') {
        const winner = await this.prisma.invoice.findUnique({ where: { orderId } });
        if (winner) return winner;
      }
      throw e;
    }
    if (!order.billingTransactionType) {
      await this.prisma.order.update({ where: { id: orderId }, data: { billingTransactionType: transactionType } });
    }
    return invoice;
  }

  /** The order with everything the invoice computation reads. */
  async loadOrderForBilling(orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        vendor: true,
        service: { include: { category: { select: { gstSection95Status: true, warrantyDays: true } } } },
        serviceItems: { include: { service: true } },
        items: { include: { product: { include: { vendor: true } } } },
        extraWorkItems: { where: { customerApproved: true }, select: EXTRA_WORK_ITEM_PUBLIC_SELECT },
        discountAllocation: true,
        customer: true, address: true, masterOrder: true,
      },
    });
    if (!order) throw new NotFoundException('Order not found');
    // The partner's registered address/state live on their approved registration (ServiceVendor
    // has none) — read once here so the partner document carries the supplier's real details.
    const partnerProfile = order.vendor?.userId
      ? await this.prisma.partnerRegistration.findFirst({
          where: { userId: order.vendor.userId, status: 'APPROVED' }, orderBy: { updatedAt: 'desc' },
          select: { fullAddress: true, city: true, state: true, pincode: true },
        })
      : null;
    return Object.assign(order, { partnerProfile });
  }

  /**
   * How the partner's document to the customer is issued (Model 1). Remont must not issue a tax
   * invoice in a partner's name without the partner's written authorisation, so the default is
   * STATEMENT: a partner service statement prepared by Remont (not a tax invoice; a registered
   * partner issues its own tax invoice). ON_BEHALF — Remont issues the partner's tax invoice on
   * the partner's behalf — is set only once the partner agreement carries that authorisation
   * (SiteSetting `partner_invoice_issuance`). Frozen on each invoice at issue.
   */
  private async partnerInvoiceIssuance(): Promise<'STATEMENT' | 'ON_BEHALF'> {
    const s = await this.prisma.siteSetting.findUnique({ where: { key: 'partner_invoice_issuance' } });
    return s?.value === 'ON_BEHALF' ? 'ON_BEHALF' : 'STATEMENT';
  }

  /**
   * Pure computation of an order's invoice documents (no numbers, no writes) — shared by first
   * issue and by an authorised reissue, so a corrected invoice is computed exactly like a new one.
   */
  async computeInvoice(order: BillingOrder) {
    // Bookings priced by the pricing engine: invoice exactly the confirmed calculation (the frozen
    // components), never a second, independently re-derived one.
    const snap: any = (order as any).pricingSnapshot;
    const snapLines = (pred: (c: any) => boolean): BillingLineInput[] => (snap?.result?.components || []).filter(pred)
      .map((c: any) => ({ description: c.label, hsnSac: c.sac || null, qty: 1, rate: Number(c.taxable), taxRatePercent: Number(c.ratePercent) }));
    // Section 9(5) — set in the PLATFORM_SERVICE branch below.
    let section95 = false;
    let taxReviewRequired = false;
    const transactionType: BillingTransactionTypeValue =
      order.billingTransactionType || resolveBillingTransactionType(order.type, order.vendor?.staffType);
    const placeOfSupply = order.snapshotState || 'Madhya Pradesh';
    const company = await getBillingCompanyConfig(this.prisma);

    // Phase 3 (M-04) — the order's real customer-facing discount, always shown on the
    // invoice from here on (was hardcoded to 0 before — see the Phase 3 report). Whether
    // it's allowed to reduce THIS invoice's taxable value follows exactly what checkout
    // already decided for the PRODUCT case (OrderDiscountAllocation.taxableValueReduced —
    // a SELLER-funded PRODUCT order had its GST already computed on the discounted amount,
    // a PLATFORM-funded one deliberately never does, an open CA question). A SERVICE
    // order's taxable value is always already discounted at checkout regardless (pre-
    // existing, unconditional) — set per-branch below, not read from the allocation flag.
    const orderDiscount = Math.round(((Number(order.couponDiscount || 0) + Number(order.membershipDiscount || 0)) + Number.EPSILON) * 100) / 100;
    // Orders predating this feature have no allocation row — fallback reproduces exactly
    // what their checkout actually did (every PRODUCT order left taxable value untouched).
    const productDiscountReducesTaxableValue = order.discountAllocation ? order.discountAllocation.taxableValueReduced : false;
    let discountReducesTaxableValue = false;

    let customerLines: BillingLineInput[] = [];
    let customerSupplierState: string | null = company.state;
    let customerSupplierGstin: string | null = company.gstin;
    let vendorLines: BillingLineInput[] = [];
    let remontLines: BillingLineInput[] = [];
    let remontPlaceOfSupply = placeOfSupply;
    let bookingFee = 0;
    // Model 1 only: how the partner document is issued and how the commission was derived,
    // frozen into the snapshot so later setting/rule edits never change an issued document.
    let partnerDocument: Record<string, unknown> | null = null;

    if (transactionType === 'DIRECT_PROJECT' && snap?.params?.model === 'IN_HOUSE') {
      // In-house booking priced by the engine: every component is Remont's own supply.
      customerLines = snapLines(() => true);
      discountReducesTaxableValue = true; // component values are already net of the discount
      if (order.vendor) partnerDocument = { technician: order.vendor.fullName || order.vendor.businessName || null };
    } else if (transactionType === 'DIRECT_PROJECT') {
      // Type 2 — Remont's own team fulfils the work. Full project value, one tax invoice.
      // Each line resolves its OWN GST rate by its own HSN/SAC — different services
      // legitimately sit in different GST slabs, so this is never a single blanket rate.
      // Same service GST source checkout charged with (TaxConfig/override, else 18%).
      const svcTax = await buildServiceTaxResolver(this.prisma);
      customerLines = order.serviceItems.map((si) => ({
        // The PDF's Qty column is narrow, so a measurement line names its unit here.
        description: si.measuredQuantity != null && si.unitType ? `${si.service.name} (per ${UNIT_TYPES[si.unitType] || si.unitType})` : si.service.name,
        hsnSac: si.service.hsnSac || svcTax.defaultHsn,
        // Measurement lines bill the entered amount (5000 sq. ft. × ₹25); others their count.
        qty: si.measuredQuantity != null ? Number(si.measuredQuantity) : si.quantity,
        unit: si.measuredQuantity != null && si.unitType ? (UNIT_TYPES[si.unitType] || si.unitType) : si.service.unit,
        rate: Number(si.unitPrice),
        taxRatePercent: svcTax.rateFor(si.service.hsnSac, si.service.gstOverridePercent),
      }));
      for (const ew of order.extraWorkItems) {
        customerLines.push({ description: ew.description, qty: 1, rate: Number(ew.amount), taxRatePercent: svcTax.rateFor(order.service?.hsnSac, order.service?.gstOverridePercent) });
      }
      // Minimum service charge top-up frozen at checkout — its own visible line, same rate.
      if (Number(order.minimumChargeAdjustment) > 0) {
        customerLines.push({
          description: 'Minimum service charge adjustment', hsnSac: order.service?.hsnSac || svcTax.defaultHsn, qty: 1,
          rate: Number(order.minimumChargeAdjustment), taxRatePercent: svcTax.rateFor(order.service?.hsnSac, order.service?.gstOverridePercent),
        });
      }
      // Phase 3 (M-04) — checkout already computed this order's GST on the discounted
      // amount (unconditional for every SERVICE order); mirror that here so the invoice's
      // taxable value/GST/total agree with what checkout actually charged, instead of
      // silently pricing every line at full rate while `discount` sat hardcoded at 0.
      customerLines = distributeInvoiceDiscount(customerLines, orderDiscount);
      discountReducesTaxableValue = true;
      // The Remont employee who performed the service, printed on Remont's invoice.
      if (order.vendor) partnerDocument = { technician: order.vendor.fullName || order.vendor.businessName || null };
    } else if (transactionType === 'PLATFORM_SERVICE') {
      // Type 1 — a partner fulfils the job. TWO separate legal billing documents are
      // always kept apart, never merged into one Remont invoice:
      //   (1) Partner Service Invoice (vendorLines below) — issued in the partner's own
      //       name for the partner's share; GST only if the partner is itself
      //       GST-registered (never assumed/fabricated for an unregistered partner).
      //   (2) Remont Platform Fee Invoice (remontLines below) — issued by Remont India
      //       Private Limited for Remont's fee alone, taxed under its own SAC (business
      //       auxiliary service), never the underlying service's SAC.
      // The customer page is a third, informational summary only (never itself a formal
      // tax invoice — no supplierGstin, so it's never mistaken for one) that shows both
      // amounts PLUS the GST on the platform fee for transparency, reusing the exact
      // same rate/place-of-supply the formal Remont Platform Fee Invoice uses, so the
      // numbers always agree — never a second, independently-derived GST figure.
      const svcTax = await buildServiceTaxResolver(this.prisma);
      const feeTax = await buildTaxRateResolver(this.prisma, 'PLATFORM_FEE', PLATFORM_FEE_DEFAULT_RATE);
      // serviceAmount already includes any minimum-charge top-up frozen at checkout.
      const partnerAmount = Number(order.serviceAmount) + order.extraWorkItems.reduce((s, e) => s + Number(e.amount), 0);
      // Commission is INCLUDED in the service price and deducted from the partner (vendorPayout
      // = serviceAmount − commission) — it is never charged to the customer a second time.
      // Only a fee the customer actually paid on top (Order.platformCharges) is a customer line.
      const commissionAmount = Number(order.remontCommission);
      const customerFeeAmount = Number(order.platformCharges);
      const feeRate = feeTax.rateFor(null, null);
      // No booking fee is charged at checkout, so none is printed (was a ₹49 fallback).
      bookingFee = 0;
      const serviceRate = svcTax.rateFor(order.service?.hsnSac, order.service?.gstOverridePercent);
      // Section 9(5) CGST Act: a service supplied through Remont (the e-commerce operator) by a
      // partner who is NOT GST-registered — Remont is the person liable for that GST and issues
      // the customer's tax invoice itself. Which categories are notified for 9(5) is admin
      // configuration (ServiceCategory.gstSection95Status = 'APPLICABLE'). Unregistered partner + category not
      // under 9(5) + GST charged = nobody is liable for the GST collected → flagged for review.
      const partnerRegistered = !!order.vendor?.gstin && isValidGstinFormat(String(order.vendor.gstin).trim().toUpperCase());
      // Only an EXTERNAL partner's job can be a 9(5) supply — an in-house employee's job is Remont's
      // own supply (DIRECT_PROJECT) even if this order carries an older PLATFORM_SERVICE snapshot.
      const externalPartner = !!order.vendor && order.vendor.staffType !== 'IN_HOUSE';
      if (externalPartner && !partnerRegistered) {
        if (order.service?.category?.gstSection95Status === 'APPLICABLE') section95 = true;
        else if (serviceRate > 0) taxReviewRequired = true;
      }

      // Customer summary mirrors exactly what the formal Remont Platform Fee Invoice
      // below will bill (fee + booking fee, both at feeRate) so the GST-on-fee figure
      // shown here is never a second, independently-derived number — it's the identical
      // calculateInvoice() math, just also surfaced on this informational page.
      // Phase 3 (M-04) — the partner-value line is the only one a customer discount ever
      // applied to at checkout (the platform fee/booking fee below are Remont's own take,
      // untouched by a customer coupon) — reduce only that line, not the whole array,
      // same "checkout already discounted this" reasoning as the DIRECT_PROJECT branch.
      // The customer page is a payment statement (never a tax invoice — see invoice-pdf.ts):
      // the service as charged, with the GST checkout actually collected on it.
      const [partnerLine] = distributeInvoiceDiscount(
        [{ description: order.service?.name || 'Partner Service Value', hsnSac: order.service?.hsnSac || svcTax.defaultHsn, qty: 1, rate: partnerAmount, taxRatePercent: serviceRate }],
        orderDiscount,
      );
      customerLines = [
        partnerLine,
        ...(customerFeeAmount > 0 ? [{ description: 'Remont Platform Fee', qty: 1, rate: customerFeeAmount, taxRatePercent: feeRate }] : []),
      ];
      discountReducesTaxableValue = true;
      // Set so the engine computes the correct GST-on-fee figure for display above — this
      // does NOT make the summary a tax invoice (invoice-pdf.ts forces the "not a GST
      // invoice" badge for this page regardless); supplierGstin stays blank so it's never
      // printed as if it carried Remont's GSTIN as an invoicing entity.
      customerSupplierState = company.state;
      // Under 9(5) the customer document IS Remont's tax invoice, so it carries Remont's GSTIN.
      customerSupplierGstin = section95 ? company.gstin : null;

      // The partner's document is addressed to the customer, so it carries exactly the service
      // value the customer was charged (after any discount) — the same line as the customer page,
      // never the undiscounted price with a GST figure the customer never paid.
      vendorLines = partnerAmount > 0 ? [partnerLine] : [];
      partnerDocument = {
        issuance: await this.partnerInvoiceIssuance(),
        partnerRegistered,
        serviceDate: order.completedAt || order.slotStart || null,
        commission: { amount: commissionAmount, base: partnerAmount, ruleLabel: order.commissionRuleLabel || null, gstRatePercent: feeRate },
      };

      // Remont's own document: the commission it earns from the partner (recipient = partner,
      // see invoice-pdf.ts), plus any customer fee actually charged.
      if (commissionAmount + customerFeeAmount > 0) {
        remontLines = [
          ...(commissionAmount > 0 ? [{ description: 'Remont Commission', hsnSac: feeTax.defaultHsn || PLATFORM_FEE_DEFAULT_SAC, qty: 1, rate: commissionAmount, taxRatePercent: feeRate }] : []),
          ...(customerFeeAmount > 0 ? [{ description: 'Remont Platform Fee', hsnSac: feeTax.defaultHsn || PLATFORM_FEE_DEFAULT_SAC, qty: 1, rate: customerFeeAmount, taxRatePercent: feeRate }] : []),
        ];
      }
      if (snap?.params?.model === 'MARKETPLACE') {
        // Partner marketplace, from the confirmed calculation. Three documents, none mixing suppliers:
        // the partner's document for their share; Remont's platform fee invoice to the CUSTOMER (who
        // paid it); and the customer page — a booking summary of everything paid, or under 9(5)
        // Remont's tax invoice as e-commerce operator for the partner's service only.
        section95 = !!snap.params.section95 && !partnerRegistered;
        taxReviewRequired = false;
        const partnerLines = snapLines((c) => c.supplier === 'PARTNER');
        vendorLines = partnerLines;
        remontLines = snapLines((c) => c.supplier === 'REMONT');
        customerLines = section95 ? partnerLines : snapLines(() => true);
        customerSupplierGstin = section95 ? company.gstin : null;
        remontPlaceOfSupply = placeOfSupply;
        const result = snap.result;
        partnerDocument = { ...partnerDocument, model: 'MARKETPLACE', feeRecipient: 'CUSTOMER', commission: { amount: result.commission, base: result.discounted, ruleLabel: snap.params.lines?.[0]?.commission?.label || null, gstRatePercent: snap.params.platformFee?.ratePercent } };
      }
    } else {
      // Type 3 — marketplace product sale. The seller is the invoicing entity for the
      // product line items (per confirmed decision); admin-owned catalog items with no
      // seller vendor fall back to Remont as supplier, since there's no one else to
      // invoice as. Remont's own commission (if any) goes to the seller separately,
      // as a distinct invoice whose recipient is the seller, not the customer, taxed
      // under the platform-fee SAC like any other Remont commission.
      const prodTax = await buildTaxRateResolver(this.prisma, 'PRODUCT');
      const feeTax = await buildTaxRateResolver(this.prisma, 'PLATFORM_FEE', PLATFORM_FEE_DEFAULT_RATE);
      const sellerVendor = order.items.find((it) => it.product.vendor)?.product.vendor || null;
      customerLines = order.items.map((it) => ({
        description: it.product.name,
        hsnSac: it.product.hsnSac || prodTax.defaultHsn,
        qty: it.quantity,
        unit: it.product.unit,
        rate: Number(it.unitPrice),
        // C-04 — read the GST rate/price-type actually frozen on this OrderItem at
        // checkout (resolveProductGstLine(), Phase 8) instead of re-resolving it from the
        // Product's CURRENT hsnSac/gstOverridePercent/gstInclusive. Re-deriving live meant
        // an admin editing a product's tax config after the order was placed silently
        // changed a past, possibly-already-issued invoice's numbers — and, independent of
        // any later edit, an already-GST-inclusive item was always mis-priced-type'd as
        // EXCLUSIVE here (priceType was never even set), so GST was added a second time on
        // top of a price that already included it. `it.gstRatePercent`/`it.gstInclusive`
        // are null only for a legacy line created before this snapshot existed — those
        // fall back to today's live-resolution, unchanged.
        taxRatePercent: it.gstRatePercent != null ? Number(it.gstRatePercent) : prodTax.rateFor(it.product.hsnSac, it.product.gstOverridePercent),
        priceType: (it.gstRatePercent != null ? it.gstInclusive : prodTax.priceTypeFor(it.product.hsnSac, it.product.categoryId, it.product.gstInclusive) === 'INCLUSIVE') ? 'INCLUSIVE' as const : 'EXCLUSIVE' as const,
      }));
      if (sellerVendor) {
        // The seller's GSTIN state prefix is authoritative when present — more reliable
        // than the free-text `state` field, which only matters as a fallback for a
        // seller who hasn't provided a GSTIN at all.
        customerSupplierState = stateFromGstin(sellerVendor.gstNumber) || sellerVendor.state || null;
        customerSupplierGstin = sellerVendor.gstNumber || null;
      }
      // Phase 3 (C-02/M-04) — only a SELLER-funded coupon's discount reduces this invoice's
      // taxable value (mirrors what checkout's applySellerFundedDiscountToProductGst()
      // already did to order.productsTaxableAmount — see OrderDiscountAllocation). A
      // PLATFORM-funded discount (the default) leaves every line exactly at full rate —
      // whether it should legally reduce a seller's taxable value is an open CA question,
      // never guessed here — and is instead netted off customerTotal post-tax below
      // (buildInvoiceBreakdown's discount/discountReducesTaxableValue=false path).
      if (productDiscountReducesTaxableValue) {
        customerLines = distributeInvoiceDiscount(customerLines, orderDiscount);
      }
      discountReducesTaxableValue = productDiscountReducesTaxableValue;

      const commission = Number(order.remontCommission);
      if (sellerVendor && commission > 0) {
        const sellerState = stateFromGstin(sellerVendor.gstNumber) || sellerVendor.state || placeOfSupply;
        remontLines = [{ description: 'Marketplace Commission', hsnSac: feeTax.defaultHsn || PLATFORM_FEE_DEFAULT_SAC, qty: 1, rate: commission, taxRatePercent: feeTax.rateFor(null, null) }];
        remontPlaceOfSupply = sellerState;
      }
    }

    const breakdown = buildInvoiceBreakdown({
      orderNumber: order.orderNumber,
      transactionType,
      placeOfSupply,
      remontState: company.state,
      remontGstin: company.gstin,
      bookingFee,
      customerLines,
      customerSupplierState,
      customerSupplierGstin,
      vendorLines,
      // only a validated GSTIN makes the partner document carry GST (stateFromGstin reads just the prefix)
      vendorGstin: partnerDocument && !partnerDocument.partnerRegistered ? null : order.vendor?.gstin,
      remontLines,
      remontPlaceOfSupply,
      discount: orderDiscount,
      discountReducesTaxableValue,
      // A service customer document equals the exact amount charged (checkout never rounds);
      // product invoices keep their existing whole-rupee rounding unchanged.
      customerRoundToRupee: transactionType === 'MARKETPLACE_PRODUCT',
    });

    // C-05 — freeze this invoice's party identity (supplier/recipient name, address,
    // GSTIN, state) exactly once, right now, at generation time — the one moment `order`/
    // `company` are legitimately live. Reuses buildInvoiceViewModel() itself (the same
    // function invoice-pdf.ts renders from) rather than re-deriving the party logic a
    // second time, so the two can never drift. Every later render (invoice-pdf.ts) prefers
    // this frozen block over re-reading the seller's/customer's/Remont's CURRENT master
    // data, so an issued invoice's legal party details can never silently change after the
    // fact just because someone edits a profile/business listing later.
    if (partnerDocument) (breakdown as any).lineItemsSnapshot = { ...(breakdown.lineItemsSnapshot as any), partnerDocument };
    const partySnapshotSource = { ...breakdown, section95, taxReviewRequired, generatedAt: new Date() };
    const parties: Record<string, { supplier: unknown; recipient: unknown }> = {};
    for (const [key, docKind] of [['customer', 'CUSTOMER'], ['vendor', 'VENDOR'], ['remont', 'REMONT']] as [string, InvoiceDocKind][]) {
      const vm = buildInvoiceViewModel(partySnapshotSource, docKind, { company, order });
      parties[key] = { supplier: vm.supplier, recipient: vm.recipient };
    }
    (breakdown as any).lineItemsSnapshot = { ...(breakdown.lineItemsSnapshot as any), parties };
    return { breakdown, transactionType, hasVendorDoc: vendorLines.length > 0, hasRemontDoc: remontLines.length > 0, section95, taxReviewRequired };
  }

  /**
   * Phase 6 (C-06) — the formal GST correction document for a refund that happens AFTER an
   * Invoice was already issued for this order. Called by RefundsService.decide() right after
   * money actually moves. Never touches the original Invoice row (immutable — Phase 4);
   * reuses its already-computed customerSubtotal/cgst/sgst/igst, scaled by the refund's
   * share of the invoice total, rather than re-deriving GST. A no-op (returns null) when no
   * Invoice exists for this order at all — there's nothing to formally correct, and this
   * phase does not invent invoicing for orders that were never invoiced.
   */
  async issueCreditNote(orderId: string, refundRequestId: string | undefined, refundAmount: number, reason: string) {
    if (refundAmount <= 0) return null;
    const invoice = await this.prisma.invoice.findUnique({ where: { orderId } });
    if (!invoice) return null;
    // One refund → its credit notes exactly once (a retried finalisation returns what was issued).
    if (refundRequestId) {
      const issued = await this.prisma.creditNote.findMany({ where: { refundRequestId, invoiceId: invoice.id }, orderBy: { issuedAt: 'asc' } });
      if (issued.length) return issued.find((c) => c.documentKind !== 'REMONT') || issued[0];
    }
    // Partner marketplace (Remont's fee invoiced to the customer): each supplier's own document is
    // credited — Remont's fee invoice (reversing Remont's GST) and the partner's document (or, under
    // 9(5), Remont's own tax invoice for the service) — in proportion to what the customer paid.
    if ((invoice.lineItemsSnapshot as any)?.partnerDocument?.feeRecipient === 'CUSTOMER') {
      return this.issueMarketplaceCreditNotes(invoice, orderId, refundRequestId, refundAmount, reason);
    }
    const invoiceTotal = Number(invoice.customerTotal);
    if (invoiceTotal <= 0) return null;

    const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
    const ratio = Math.min(1, refundAmount / invoiceTotal);
    const taxableValueReversed = round2(Number(invoice.customerSubtotal) * ratio);
    const cgstReversed = round2(Number(invoice.customerCgst) * ratio);
    const sgstReversed = round2(Number(invoice.customerSgst) * ratio);
    const igstReversed = round2(Number(invoice.customerIgst) * ratio);
    const totalReversed = round2(Math.min(refundAmount, invoiceTotal));

    return this.prisma.$transaction(async (tx) => {
      const creditNoteNumber = await nextInvoiceDocumentNumber(tx, 'CREDIT_NOTE');
      return tx.creditNote.create({
        data: {
          creditNoteNumber, invoiceId: invoice.id, orderId, refundRequestId, reason,
          taxableValueReversed, cgstReversed, sgstReversed, igstReversed, totalReversed,
          kind: 'REFUND', originalInvoiceNumber: invoice.invoiceNumber,
        },
      });
    });
  }

  private async issueMarketplaceCreditNotes(invoice: any, orderId: string, refundRequestId: string | undefined, refundAmount: number, reason: string) {
    const n = (v: any) => Number(v || 0);
    // what the customer was charged across both suppliers' documents
    const serviceDoc = invoice.section95
      ? { kind: 'CUSTOMER', number: invoice.invoiceNumber, taxable: n(invoice.customerSubtotal), cgst: n(invoice.customerCgst), sgst: n(invoice.customerSgst), igst: n(invoice.customerIgst), total: n(invoice.customerTotal) }
      : { kind: 'VENDOR', number: invoice.vendorDocumentNumber, taxable: n(invoice.vendorLabor), cgst: n(invoice.vendorCgst), sgst: n(invoice.vendorSgst), igst: r2(n(invoice.vendorTotal) - n(invoice.vendorLabor) - n(invoice.vendorCgst) - n(invoice.vendorSgst)), total: n(invoice.vendorTotal) };
    const feeDoc = { kind: 'REMONT', number: invoice.remontDocumentNumber, taxable: r2(n(invoice.platformCommission) + n(invoice.bookingFee)), cgst: n(invoice.remontCgst), sgst: n(invoice.remontSgst), igst: n(invoice.remontIgst), total: n(invoice.remontTotal) };
    const charged = r2(serviceDoc.total + feeDoc.total);
    if (charged <= 0) return null;
    const ratio = Math.min(1, refundAmount / charged);
    const refund = r2(Math.min(refundAmount, charged));
    const part = (d: typeof feeDoc, total: number) => {
      const k = d.total > 0 ? total / d.total : 0;
      const cgst = r2(d.cgst * k), sgst = r2(d.sgst * k), igst = r2(d.igst * k);
      return { taxableValueReversed: r2(total - cgst - sgst - igst), cgstReversed: cgst, sgstReversed: sgst, igstReversed: igst, totalReversed: total };
    };
    const feeShare = feeDoc.number ? r2(Math.min(feeDoc.total, feeDoc.total * ratio)) : 0;
    const serviceShare = r2(refund - feeShare); // the remainder, so the notes add up to the refund exactly
    return this.prisma.$transaction(async (tx) => {
      const created: any[] = [];
      for (const [d, total] of [[serviceDoc, serviceShare], [feeDoc, feeShare]] as const) {
        if (!(total > 0) || !d.number) continue;
        created.push(await tx.creditNote.create({ data: {
          creditNoteNumber: await nextInvoiceDocumentNumber(tx, 'CREDIT_NOTE'), invoiceId: invoice.id, orderId, refundRequestId, reason,
          ...part(d, total), kind: 'REFUND', originalInvoiceNumber: d.number, documentKind: d.kind,
        } }));
      }
      return created.find((c) => c.documentKind !== 'REMONT') || created[0] || null;
    });
  }

  // order.vendor is the ServiceVendor FK (order.vendorId) — always null for a PRODUCT order,
  // so it alone can never authorize that order's own product seller. A product order's
  // invoicing entity is instead whichever ProductVendor owns its line items (see Type 3
  // branch in generateForOrder() above), so that seller must also be allowed through.
  private isAuthorizedForInvoice(userId: string, order: { customerId: string; vendor?: { userId: string } | null; items?: { product?: { vendor?: { userId: string } | null } | null }[] }): boolean {
    if (order.customerId === userId) return true;
    if (order.vendor?.userId === userId) return true;
    return !!order.items?.some((it) => it.product?.vendor?.userId === userId);
  }

  async generate(userId: string, orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { vendor: true, items: { include: { product: { include: { vendor: true } } } } },
    });
    if (!order) throw new NotFoundException();
    // Previously ungated — any authenticated user could generate (and thereby read, since
    // the created row is returned directly) another customer's invoice by orderId alone.
    if (!this.isAuthorizedForInvoice(userId, order)) throw new ForbiddenException();
    return this.generateForOrder(orderId);
  }

  async get(userId: string, orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { invoice: true, vendor: true, items: { include: { product: { include: { vendor: true } } } } },
    });
    if (!order?.invoice) throw new NotFoundException();
    if (!this.isAuthorizedForInvoice(userId, order)) throw new ForbiddenException();
    return order.invoice;
  }

  async getPdfBuffer(userId: string, orderId: string, docKind: InvoicePdfRequest) {
    const order = await this.fetchOrderForPdf(orderId);
    if (!this.isAuthorizedForInvoice(userId, order)) throw new ForbiddenException();
    if (docKind === 'ALL') return this.renderPdfForOrder(order, this.documentsVisibleTo(userId, order), true);
    // Phase 8 (H-08/Workstream 5) — isAuthorizedForInvoice() is deliberately "any party to
    // this order" for every docKind, which was harmless while the controller only ever
    // requested 'CUSTOMER'. Now that docKind is caller-selectable, a MARKETPLACE_PRODUCT
    // order's REMONT page (Remont's commission invoice TO THE SELLER — see invoice-pdf.ts's
    // recipient logic) must stay seller/admin-only: it is not addressed to the customer,
    // who is otherwise authorized on this order for the pages that ARE addressed to them.
    if (docKind === 'REMONT' && order.invoice?.transactionType === 'MARKETPLACE_PRODUCT') {
      const isSeller = !!order.items?.some((it: any) => it.product?.vendor?.userId === userId);
      if (!isSeller) throw new ForbiddenException();
    }
    return this.renderPdfForOrder(order, [docKind], false);
  }

  /** Unrestricted variant for the admin panel — AdminController already gates by role. */
  async getPdfBufferAdmin(orderId: string, docKind: InvoicePdfRequest) {
    const order = await this.fetchOrderForPdf(orderId);
    if (docKind === 'ALL') return this.renderPdfForOrder(order, this.issuedDocuments(order.invoice), true);
    return this.renderPdfForOrder(order, [docKind], false);
  }

  /** The documents actually issued for this invoice (a VENDOR/REMONT page exists only with its number). */
  private issuedDocuments(invoice: any): InvoiceDocKind[] {
    return ['CUSTOMER', ...(invoice.vendorDocumentNumber ? ['VENDOR'] : []), ...(invoice.remontDocumentNumber ? ['REMONT'] : [])] as InvoiceDocKind[];
  }

  /**
   * Combined download for a party to the order: only the documents that party issued or is
   * the recipient of — the customer gets the customer page and the partner's document to them;
   * the partner gets their own document and Remont's commission invoice to them; the seller
   * gets their product invoice and Remont's commission invoice to them.
   */
  private documentsVisibleTo(userId: string, order: any): InvoiceDocKind[] {
    const issued = this.issuedDocuments(order.invoice);
    const kinds = new Set<InvoiceDocKind>();
    const marketplace = order.invoice.transactionType === 'MARKETPLACE_PRODUCT';
    // Marketplace jobs: Remont's platform fee invoice is addressed to the customer, not the partner.
    const feeToCustomer = (order.invoice.lineItemsSnapshot as any)?.partnerDocument?.feeRecipient === 'CUSTOMER';
    if (order.customerId === userId) { kinds.add('CUSTOMER'); kinds.add('VENDOR'); if (feeToCustomer) kinds.add('REMONT'); }
    if (order.vendor?.userId === userId) { kinds.add('VENDOR'); if (!feeToCustomer) kinds.add('REMONT'); }
    if (order.items?.some((it: any) => it.product?.vendor?.userId === userId)) { kinds.add('CUSTOMER'); if (marketplace) kinds.add('REMONT'); }
    return issued.filter((k) => kinds.has(k));
  }

  /** What the customer actually paid for this order, and by what means — from real payment rows. */
  async paymentInfoFor(order: any, total: number): Promise<InvoicePaymentInfo> {
    const txs = await this.prisma.paymentTransaction.findMany({
      where: {
        status: 'PAID', isWalletTopup: false, refundRequestId: null,
        // a cart payment is stored with orderId = MasterOrder.id (masterOrderId set on newer rows)
        OR: [{ orderId: order.id }, ...(order.masterOrderId ? [{ masterOrderId: order.masterOrderId }, { orderId: order.masterOrderId }] : [])],
      },
      orderBy: { createdAt: 'desc' },
    });
    const wallet = Number(order.walletUsed || 0);
    const ownPaid = txs.filter((t) => t.orderId === order.id).reduce((a, t) => a + Number(t.amount), 0);
    // Fully paid (refunds are reversed by credit notes, never by rewriting the invoice).
    const fullyPaid = order.paymentStatus === 'PAID' || order.paymentStatus === 'REFUNDED';
    const received = fullyPaid ? total : Math.min(total, r2(ownPaid + Number(order.cartPaidAmount || 0) + wallet));
    const refs: string[] = [];
    const tx = txs[0];
    if (tx) {
      if (tx.collectionMode) refs.push(`${tx.collectionMode} collected by partner`);
      else refs.push(`${tx.gateway === 'RAZORPAY' ? 'Razorpay' : tx.gateway} ${tx.gatewayPaymentId || tx.gatewayOrderId || ''}`.trim());
    }
    if (wallet > 0) refs.push(`Remont wallet Rs. ${wallet.toFixed(2)}`);
    if (!refs.length && order.paymentMethod === 'COD') refs.push(fullyPaid ? 'Cash on delivery' : 'Cash on delivery — payable on delivery');
    return { received: r2(received), reference: refs.join(' · ') || null };
  }

  /** A credit note PDF — for a party to the order (customer / partner / seller) or an admin (userId null). */
  async getCreditNotePdf(userId: string | null, creditNoteId: string) {
    const cn = await this.prisma.creditNote.findUnique({ where: { id: creditNoteId } });
    if (!cn) throw new NotFoundException('Credit note not found');
    const order = await this.fetchOrderForPdf(cn.orderId);
    if (userId && !this.isAuthorizedForInvoice(userId, order)) throw new ForbiddenException();
    const company = await getBillingCompanyConfig(this.prisma);
    return { buffer: await renderInvoiceBundlePdf([{ kind: 'CREDIT_NOTE', invoice: order.invoice, creditNote: cn }], { company, order }), number: cn.creditNoteNumber };
  }

  /** Credit notes issued against an order's invoice (customer-visible list). */
  async listCreditNotes(userId: string, orderId: string) {
    const order = await this.fetchOrderForPdf(orderId);
    if (!this.isAuthorizedForInvoice(userId, order)) throw new ForbiddenException();
    return this.prisma.creditNote.findMany({
      where: { orderId },
      select: { id: true, creditNoteNumber: true, kind: true, reason: true, totalReversed: true, issuedAt: true, originalInvoiceNumber: true },
      orderBy: { issuedAt: 'asc' },
    });
  }

  /** Admin: the invoice as it stands, every superseded version, and every credit note. */
  async history(orderId: string) {
    const invoice = await this.prisma.invoice.findUnique({
      where: { orderId },
      include: { versions: { orderBy: { version: 'asc' } }, creditNotes: { orderBy: { issuedAt: 'asc' } } },
    });
    if (!invoice) throw new NotFoundException('No invoice for this order');
    const { versions, creditNotes, ...current } = invoice;
    return {
      current: {
        id: current.id, version: current.version, invoiceNumber: current.invoiceNumber,
        vendorDocumentNumber: current.vendorDocumentNumber, remontDocumentNumber: current.remontDocumentNumber,
        transactionType: current.transactionType, section95: current.section95, taxReviewRequired: current.taxReviewRequired,
        customerTotal: current.customerTotal, generatedAt: current.generatedAt,
      },
      versions: versions.map((v) => ({ version: v.version, invoiceNumber: v.invoiceNumber, vendorDocumentNumber: v.vendorDocumentNumber, remontDocumentNumber: v.remontDocumentNumber, customerTotal: (v.snapshot as any)?.customerTotal ?? null, reason: v.reason, supersededBy: v.supersededBy, supersededAt: v.supersededAt, creditNoteId: v.creditNoteId })),
      creditNotes: creditNotes.map((c) => ({ id: c.id, creditNoteNumber: c.creditNoteNumber, kind: c.kind, reason: c.reason, totalReversed: c.totalReversed, issuedAt: c.issuedAt, originalInvoiceNumber: c.originalInvoiceNumber, refundRequestId: c.refundRequestId })),
    };
  }

  /**
   * Reissue preview — what a corrected invoice would contain, computed from the order exactly as
   * a new invoice would be, next to what was issued. Writes nothing.
   */
  async reissuePreview(orderId: string) {
    const invoice = await this.prisma.invoice.findUnique({ where: { orderId }, include: { creditNotes: true } });
    if (!invoice) throw new NotFoundException('No invoice for this order');
    const order = await this.loadOrderForBilling(orderId);
    const next = await this.computeInvoice(order);
    const issued = { customerTotal: Number(invoice.customerTotal), customerSubtotal: Number(invoice.customerSubtotal), gst: r2(Number(invoice.customerCgst) + Number(invoice.customerSgst) + Number(invoice.customerIgst)), section95: invoice.section95, transactionType: invoice.transactionType };
    const b: any = next.breakdown;
    const corrected = { customerTotal: Number(b.customerTotal), customerSubtotal: Number(b.customerSubtotal), gst: r2(Number(b.customerCgst) + Number(b.customerSgst) + Number(b.customerIgst)), section95: next.section95, transactionType: next.transactionType };
    const paid = r2(Number(order.totalAmount) + Number(order.walletUsed || 0));
    const refundCredits = invoice.creditNotes.filter((c) => c.kind !== 'INVOICE_CANCELLATION');
    return {
      invoiceNumber: invoice.invoiceNumber, version: invoice.version,
      issued, corrected,
      orderAmountPaid: paid,
      issuedMatchesPaid: Math.abs(issued.customerTotal - paid) < 1,
      correctedMatchesPaid: Math.abs(corrected.customerTotal - paid) < 1,
      changes: Object.keys(issued).filter((k) => (issued as any)[k] !== (corrected as any)[k]),
      refundCreditNotesCarriedForward: refundCredits.map((c) => ({ creditNoteNumber: c.creditNoteNumber, totalReversed: Number(c.totalReversed) })),
      effect: 'The issued invoice is kept unchanged as a version record and cancelled by a credit note for its remaining value; a corrected invoice is issued under new numbers; refund credit notes already issued are re-issued against the corrected invoice so the net position equals what the customer actually paid and was refunded.',
    };
  }

  /**
   * Authorised correction of an issued invoice (SUPER_ADMIN, mandatory reason). Never edits or
   * deletes the issued document: its full row is archived as an InvoiceVersion, a cancellation
   * credit note reverses whatever value it still carries, the corrected invoice gets NEW numbers
   * in the same series, earlier refund credit notes are carried onto it, and everything is audited.
   */
  async reissue(actor: { sub: string; role: UserRole }, orderId: string, reason: string, expectedVersion?: number) {
    const why = String(reason || '').trim();
    if (why.length < 10) throw new BadRequestException('A reason of at least 10 characters is required to reissue an invoice');
    const current = await this.prisma.invoice.findUnique({ where: { orderId }, include: { creditNotes: true } });
    if (!current) throw new NotFoundException('No invoice for this order');
    if (expectedVersion != null && Number(expectedVersion) !== current.version) throw new ConflictException('The invoice changed since the preview — review it again');
    const order = await this.loadOrderForBilling(orderId);
    const next = await this.computeInvoice(order);

    const result = await this.prisma.$transaction(async (tx) => {
      // Serialise reissues of the same invoice; the version guard below rejects a stale one.
      await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', `invoice-reissue:${current.id}`);
      const fresh = await tx.invoice.findUnique({ where: { id: current.id }, include: { creditNotes: true } });
      if (!fresh || fresh.version !== current.version) throw new ConflictException('The invoice was reissued concurrently — review it again');

      // 1. Cancel what the issued invoice still carries (net of credit notes already issued on it).
      const prior = fresh.creditNotes.filter((c) => c.originalInvoiceNumber == null || c.originalInvoiceNumber === fresh.invoiceNumber);
      const sum = (k: 'taxableValueReversed' | 'cgstReversed' | 'sgstReversed' | 'igstReversed' | 'totalReversed') => prior.reduce((a, c) => a + Number(c[k]), 0);
      const remaining = {
        taxableValueReversed: r2(Number(fresh.customerSubtotal) - sum('taxableValueReversed')),
        cgstReversed: r2(Number(fresh.customerCgst) - sum('cgstReversed')),
        sgstReversed: r2(Number(fresh.customerSgst) - sum('sgstReversed')),
        igstReversed: r2(Number(fresh.customerIgst) - sum('igstReversed')),
        totalReversed: r2(Number(fresh.customerTotal) - sum('totalReversed')),
      };
      // Older credit notes predating originalInvoiceNumber: record which document they reversed.
      await tx.creditNote.updateMany({ where: { invoiceId: fresh.id, originalInvoiceNumber: null }, data: { originalInvoiceNumber: fresh.invoiceNumber } });
      const cancellation = remaining.totalReversed > 0
        ? await tx.creditNote.create({ data: {
            creditNoteNumber: await nextInvoiceDocumentNumber(tx, 'CREDIT_NOTE'), invoiceId: fresh.id, orderId,
            reason: why, kind: 'INVOICE_CANCELLATION', originalInvoiceNumber: fresh.invoiceNumber, ...remaining,
          } })
        : null;

      // 2. Archive the issued row exactly as it was.
      const { creditNotes: _cn, ...issuedRow } = fresh;
      await tx.invoiceVersion.create({ data: {
        invoiceId: fresh.id, version: fresh.version, invoiceNumber: fresh.invoiceNumber,
        vendorDocumentNumber: fresh.vendorDocumentNumber, remontDocumentNumber: fresh.remontDocumentNumber,
        snapshot: JSON.parse(JSON.stringify(issuedRow)), reason: why, supersededBy: actor.sub, creditNoteId: cancellation?.id ?? null,
      } });

      // 3. The corrected invoice — new numbers, version + 1.
      const updated = await tx.invoice.update({
        where: { id: fresh.id },
        data: {
          ...(next.breakdown as any), section95: next.section95, taxReviewRequired: next.taxReviewRequired,
          invoiceNumber: await nextInvoiceDocumentNumber(tx, 'CUSTOMER_TAX_INVOICE'),
          vendorDocumentNumber: next.hasVendorDoc ? await nextInvoiceDocumentNumber(tx, 'PARTNER_SETTLEMENT_INVOICE') : null,
          remontDocumentNumber: next.hasRemontDoc ? await nextInvoiceDocumentNumber(tx, 'PLATFORM_FEE_INVOICE') : null,
          version: fresh.version + 1, generatedAt: new Date(),
        },
      });

      // 4. Refunds already credited stay credited — re-issued against the corrected invoice.
      const carried: string[] = [];
      const newTotal = Number(updated.customerTotal);
      for (const c of prior.filter((x) => x.kind !== 'INVOICE_CANCELLATION')) {
        const ratio = newTotal > 0 ? Math.min(1, Number(c.totalReversed) / newTotal) : 0;
        const cn = await tx.creditNote.create({ data: {
          creditNoteNumber: await nextInvoiceDocumentNumber(tx, 'CREDIT_NOTE'), invoiceId: fresh.id, orderId, refundRequestId: c.refundRequestId,
          reason: `${c.reason} (re-issued against corrected invoice ${updated.invoiceNumber}; originally ${c.creditNoteNumber})`,
          kind: 'REFUND', originalInvoiceNumber: updated.invoiceNumber,
          taxableValueReversed: r2(Number(updated.customerSubtotal) * ratio), cgstReversed: r2(Number(updated.customerCgst) * ratio),
          sgstReversed: r2(Number(updated.customerSgst) * ratio), igstReversed: r2(Number(updated.customerIgst) * ratio),
          totalReversed: r2(Math.min(Number(c.totalReversed), newTotal)),
        } });
        carried.push(cn.creditNoteNumber);
      }
      await logAudit(tx, {
        actorId: actor.sub, actorRole: actor.role, action: 'INVOICE_REISSUED', targetType: 'Invoice', targetId: fresh.id,
        metadata: {
          orderId, reason: why, fromVersion: fresh.version, toVersion: updated.version,
          supersededInvoiceNumber: fresh.invoiceNumber, newInvoiceNumber: updated.invoiceNumber,
          cancellationCreditNote: cancellation?.creditNoteNumber ?? null, carriedCreditNotes: carried,
          oldTotal: Number(fresh.customerTotal), newTotal,
        },
      });
      return { invoice: updated, cancellationCreditNote: cancellation?.creditNoteNumber ?? null, carriedCreditNotes: carried };
    }, { timeout: 30000 });
    return result;
  }

  /**
   * Best-effort automatic issue for product orders (at hand-over to logistics and on delivery).
   * Idempotent; a failure is recorded on the order for the admin retry queue, never thrown.
   */
  async autoIssueProductInvoice(orderId: string) {
    try {
      await this.generateForOrder(orderId);
      await this.prisma.order.update({ where: { id: orderId }, data: { invoiceGenerationFailed: false, invoiceGenerationError: null } });
    } catch (e: any) {
      this.logger.warn(`Product invoice for ${orderId} not issued: ${e?.message || e}`);
      await this.prisma.order.update({
        where: { id: orderId },
        data: { invoiceGenerationFailed: true, invoiceGenerationError: String(e?.message || e).slice(0, 1000) },
      }).catch(() => {});
    }
  }

  private async fetchOrderForPdf(orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        invoice: true, vendor: true, customer: true, address: true, masterOrder: true,
        service: { include: { category: { select: { warrantyDays: true } } } },
        items: { include: { product: { include: { vendor: true } } } },
      },
    });
    if (!order?.invoice) throw new NotFoundException('No invoice has been issued for this order yet');
    return order;
  }

  private async renderPdfForOrder(order: any, docKinds: InvoiceDocKind[], withCreditNotes: boolean) {
    for (const k of docKinds) {
      if (k === 'VENDOR' && !order.invoice.vendorDocumentNumber && order.invoice.transactionType !== 'PLATFORM_SERVICE') throw new NotFoundException('No partner document was issued for this order');
      if (k === 'REMONT' && !order.invoice.remontDocumentNumber && !(Number(order.invoice.remontTotal) > 0)) throw new NotFoundException('No Remont commission document was issued for this order');
    }
    const company = await getBillingCompanyConfig(this.prisma);
    const payment = docKinds.includes('CUSTOMER') ? await this.paymentInfoFor(order, Number(order.invoice.customerTotal)) : null;
    const pages: InvoicePdfPage[] = docKinds.map((docKind) => ({ kind: 'INVOICE' as const, invoice: order.invoice, docKind }));
    if (withCreditNotes && docKinds.includes('CUSTOMER')) {
      // only notes against documents this party receives
      const notes = await this.prisma.creditNote.findMany({ where: { invoiceId: order.invoice.id, documentKind: { in: docKinds } }, orderBy: { issuedAt: 'asc' } });
      for (const creditNote of notes) pages.push({ kind: 'CREDIT_NOTE', invoice: order.invoice, creditNote });
    }
    return renderInvoiceBundlePdf(pages, { company, order, payment });
  }
}

type BillingOrder = Awaited<ReturnType<InvoicesService['loadOrderForBilling']>>;

@ApiTags('Invoices')
@ApiBearerAuth() @UseGuards(JwtAuthGuard)
@Controller('invoices')
export class InvoicesController {
  constructor(private inv: InvoicesService) {}
  @Post('orders/:orderId/generate') gen(@CurrentUser() u: JwtPayload, @Param('orderId') id: string) { return this.inv.generate(u.sub, id); }
  @Get('orders/:orderId') get(@CurrentUser() u: JwtPayload, @Param('orderId') id: string) {
    return this.inv.get(u.sub, id);
  }
  // Phase 8 (H-08) — getPdfBuffer() already accepts/authorizes any of the 3 docKinds (the
  // SAME isAuthorizedForInvoice() check regardless of which page is requested — a seller is
  // already allowed through for their own order, a partner for theirs), but this route used
  // to hardcode 'CUSTOMER', so a seller/partner had no way to ever reach their OWN
  // commission/settlement-invoice page for an order they're legitimately part of. Defaults
  // to 'CUSTOMER' — every existing caller/URL is byte-for-byte unchanged.
  // docKind=ALL — one PDF with every document the caller is party to, plus credit notes.
  @Get('orders/:orderId/pdf')
  async pdf(@CurrentUser() u: JwtPayload, @Param('orderId') id: string, @Query('docKind') docKind: string | undefined, @Res() res: Response) {
    const kind: InvoicePdfRequest = docKind === 'VENDOR' || docKind === 'REMONT' || docKind === 'ALL' ? docKind : 'CUSTOMER';
    const buf = await this.inv.getPdfBuffer(u.sub, id, kind);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="invoice-${id}-${kind.toLowerCase()}.pdf"`);
    res.send(buf);
  }
  @Get('orders/:orderId/credit-notes') creditNotes(@CurrentUser() u: JwtPayload, @Param('orderId') id: string) {
    return this.inv.listCreditNotes(u.sub, id);
  }
  @Get('credit-notes/:id/pdf')
  async creditNotePdf(@CurrentUser() u: JwtPayload, @Param('id') id: string, @Res() res: Response) {
    const { buffer, number } = await this.inv.getCreditNotePdf(u.sub, id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${number}.pdf"`);
    res.send(buffer);
  }
}

/** Admin invoice tools beyond the AdminController basics: history, credit-note PDFs, reissue. */
@ApiTags('Admin')
@ApiBearerAuth() @UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('admin/invoice-tools')
export class InvoicesAdminController {
  constructor(private inv: InvoicesService) {}
  @Get('orders/:orderId/history') history(@Param('orderId') id: string) { return this.inv.history(id); }
  @Get('credit-notes/:id/pdf')
  async creditNotePdf(@Param('id') id: string, @Res() res: Response) {
    const { buffer, number } = await this.inv.getCreditNotePdf(null, id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${number}.pdf"`);
    res.send(buffer);
  }
  // Correcting an issued tax document is a SUPER_ADMIN action — preview first, then reissue.
  @Roles(UserRole.SUPER_ADMIN)
  @Get('orders/:orderId/reissue-preview') reissuePreview(@Param('orderId') id: string) { return this.inv.reissuePreview(id); }
  @Roles(UserRole.SUPER_ADMIN)
  @Post('orders/:orderId/reissue')
  reissue(@CurrentUser() u: JwtPayload, @Param('orderId') id: string, @Body() body: { reason: string; expectedVersion?: number }) {
    return this.inv.reissue({ sub: u.sub, role: u.role as UserRole }, id, body?.reason, body?.expectedVersion);
  }
}

@Module({ controllers: [InvoicesController, InvoicesAdminController], providers: [InvoicesService], exports: [InvoicesService] })
export class InvoicesModule {}
