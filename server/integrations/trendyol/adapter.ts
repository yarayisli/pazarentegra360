import type { PackageStatus } from "../../../src/types";
import { createHttpClient } from "../http";
import {
  asArray,
  asRecord,
  basicAuth,
  chunk,
  clamp,
  money,
  num,
  pageOf,
  requireFields,
  str,
  type AdapterConfig,
  type AdapterDeps,
} from "../common";
import type {
  AdapterMethod,
  CancelReason,
  CargoProviderChange,
  ClaimApproval,
  ClaimStatus,
  ClaimsQuery,
  InvoiceLink,
  MarketplaceAdapter,
  MarketplaceClaim,
  MarketplaceOrder,
  MarketplaceSettlement,
  OrderLinesCancel,
  OrderStatusUpdate,
  SettlementKind,
  SettlementsQuery,
  MarketplaceProduct,
  MarketplaceQuestion,
  OrdersQuery,
  Page,
  PageRequest,
  QuestionAnswer,
  StockPriceUpdate,
  WriteOptions,
  WriteResult,
} from "../types";

// Trendyol Marketplace integration (docs/pazaryerleri/trendyol.md). Endpoints verified against
// developers.trendyol.com on 2026-12-18; every path below is cited there.

export const TRENDYOL_PROD_URL = "https://apigw.trendyol.com/integration/";
export const TRENDYOL_STAGE_URL = "https://stageapigw.trendyol.com/integration/";

/** Product filter: size max 100, page * size max 10,000. */
const PRODUCT_PAGE_MAX = 100;
/** getShipmentPackages v2: size max 200. */
const ORDER_PAGE_MAX = 200;
/** updatePriceAndInventory: max 1000 items per request. */
const STOCK_PRICE_BATCH = 1000;

/** Question filter: size max 50, date range max 2 weeks. */
const QUESTION_PAGE_MAX = 50;
const QUESTION_WINDOW_MS = 13 * 24 * 60 * 60 * 1000;
/** createAnswer: the answer text must be 10–2000 characters. */
export const TRENDYOL_ANSWER_MIN = 10;
export const TRENDYOL_ANSWER_MAX = 2000;

/**
 * changeCargoProvider (Türkiye): Trendyol-contracted carriers. "This operation can only be done once in 5
 * minutes for a package."
 */
export const TRENDYOL_CARGO_PROVIDERS: Readonly<Record<string, string>> = {
  YKMP: "Yurtiçi Kargo",
  ARASMP: "Aras Kargo",
  SURATMP: "Sürat Kargo",
  HOROZMP: "Horoz Lojistik",
  DHLECOMMP: "DHL eCommerce",
  PTTMP: "PTT Kargo",
  CEVAMP: "Ceva Lojistik",
  TEXMP: "Trendyol Express",
  UPSMP: "UPS Kargo",
  KOLAYGELSINMP: "Kolay Gelsin",
};

/** Cancel order package item (unsupplied): documented reason ids. */
const CANCEL_REASON_IDS: Record<CancelReason, number> = {
  OUT_OF_STOCK: 500,
  DEFECTIVE: 501,
  WRONG_PRICE: 502,
  FORCE_MAJEURE: 506,
};

/** sendInvoiceLink: invoiceNumber is 3 alphanumerics + 13 digits (required only for micro export). */
export const TRENDYOL_INVOICE_NUMBER = /^[A-Za-z0-9]{3}\d{13}$/;
/** Settlements and other financials: the interval "cannot be longer than 15 days". */
export const TRENDYOL_SETTLEMENT_WINDOW_MS = 15 * 24 * 60 * 60 * 1000;
const SETTLEMENT_PAGE_SIZE = 500;
const SETTLEMENT_TYPES = "Sale,Return,Discount,DiscountCancel,Coupon,CouponCancel";
const CLAIM_PAGE_MAX = 50;
const CLAIM_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
/** Cargo invoice items: bound the pages read for one invoice. */
const CARGO_ITEM_PAGES_MAX = 20;

export const TRENDYOL_CAPABILITIES: readonly AdapterMethod[] = [
  "fetchProducts",
  "fetchOrders",
  "updateStockPrice",
  "fetchQuestions",
  "answerQuestion",
  "updateOrderStatus",
  "changeCargoProvider",
  "sendInvoiceLink",
  "cancelOrderLines",
  "fetchClaims",
  "approveClaim",
  "fetchSettlements",
];

// Claim item statuses (getClaims). WaitingInAction is the one the seller can approve.
const CLAIM_STATUS: Record<string, ClaimStatus> = {
  WaitingInAction: "WAITING",
  Accepted: "ACCEPTED",
  WaitingFraudCheck: "ACCEPTED",
  Rejected: "REJECTED",
  Unresolved: "REJECTED",
  Cancelled: "CANCELLED",
};

const SETTLEMENT_KIND: Record<string, SettlementKind> = {
  Sale: "SALE",
  Return: "RETURN",
  Discount: "DISCOUNT",
  DiscountCancel: "DISCOUNT",
  Coupon: "COUPON",
  CouponCancel: "COUPON",
};

/** A DeductionInvoices row whose items are listed by the cargo invoice service. */
export const isTrendyolCargoInvoice = (type: string) => type.toLocaleLowerCase("tr-TR").includes("kargo fatura");

// WAITING_FOR_APPROVE: the answer is sent and waits for Trendyol's moderation.
// UNANSWERED: the 3 business days passed; REPORTED/REJECTED can no longer be answered here.
const QUESTION_STATUS: Record<string, MarketplaceQuestion["status"]> = {
  WAITING_FOR_ANSWER: "WAITING",
  WAITING_FOR_APPROVE: "ANSWERED",
  ANSWERED: "ANSWERED",
};

const STATUS_MAP: Record<string, PackageStatus> = {
  Created: "Created",
  Awaiting: "Created",
  Verified: "Created",
  Picking: "Picking",
  UnPacked: "Picking",
  Invoiced: "Invoiced",
  Shipped: "Shipped",
  AtCollectionPoint: "Shipped",
  Delivered: "Delivered",
  UnDelivered: "UnDelivered",
  Returned: "Returned",
  Cancelled: "Cancelled",
  UnSupplied: "Cancelled",
};

export function mapTrendyolStatus(status: string): PackageStatus {
  return STATUS_MAP[status] ?? "Created";
}

export function createTrendyolAdapter(config: AdapterConfig, deps: AdapterDeps = {}): MarketplaceAdapter {
  const { supplierId, apiKey, apiSecret } = requireFields("trendyol", config, ["supplierId", "apiKey", "apiSecret"]);
  const http = createHttpClient({
    baseUrl: config.testMode === true ? TRENDYOL_STAGE_URL : TRENDYOL_PROD_URL,
    // Required on every request, otherwise 403 (docs: Authorization).
    headers: { "User-Agent": `${supplierId} - SelfIntegration` },
    authorization: () => basicAuth(apiKey, apiSecret),
    // Lowest documented tier is 350 req/min for price & inventory writes; stay well below.
    rateLimit: { requestsPerSecond: 5, burst: 5 },
    ...deps,
  });
  const seller = encodeURIComponent(supplierId);
  const now = deps.now ?? Date.now;

  async function fetchProducts(query: PageRequest = {}): Promise<Page<MarketplaceProduct>> {
    const page = pageOf(query.cursor);
    const size = clamp(query.pageSize, 1, PRODUCT_PAGE_MAX, PRODUCT_PAGE_MAX);
    const res = asRecord(await http.get(`product/sellers/${seller}/products/approved`, { query: { page, size } }));
    const items: MarketplaceProduct[] = [];
    for (const content of asArray(res.content).map(asRecord)) {
      for (const v of asArray(content.variants).map(asRecord)) {
        const price = asRecord(v.price);
        items.push({
          externalId: str(v.variantId) || str(content.contentId),
          barcode: str(v.barcode),
          merchantSku: str(v.stockCode),
          title: str(content.title),
          price: num(price.salePrice),
          listPrice: price.listPrice === undefined ? undefined : num(price.listPrice),
          stock: num(asRecord(v.stock).quantity),
        });
      }
    }
    const totalPages = num(res.totalPages);
    // page * size may not exceed 10,000; larger catalogs need nextPageToken (not used in the MVP).
    const hasNext = page + 1 < totalPages && (page + 1) * size < 10_000;
    return { items, nextCursor: hasNext ? String(page + 1) : undefined };
  }

  async function fetchOrders(query: OrdersQuery = {}): Promise<Page<MarketplaceOrder>> {
    const page = pageOf(query.cursor);
    const size = clamp(query.pageSize, 1, ORDER_PAGE_MAX, 50);
    const res = asRecord(
      await http.get(`order/sellers/${seller}/v2/orders`, {
        query: {
          page,
          size,
          status: query.status,
          startDate: query.from,
          endDate: query.to,
          orderByField: "PackageLastModifiedDate",
          orderByDirection: "DESC",
        },
      }),
    );
    const items = asArray(res.content).map(asRecord).map(toOrder);
    const totalPages = num(res.totalPages);
    return { items, nextCursor: page + 1 < totalPages ? String(page + 1) : undefined };
  }

  async function updateStockPrice(updates: StockPriceUpdate[], options: WriteOptions = {}): Promise<WriteResult> {
    const items = updates.map(toInventoryItem);
    if (options.dryRun === true) return { dryRun: true, applied: false };
    if (items.length === 0) return { dryRun: false, applied: false };
    const references: string[] = [];
    for (const batch of chunk(items, STOCK_PRICE_BATCH)) {
      const res = asRecord(
        await http.post(`inventory/sellers/${seller}/products/price-and-inventory`, { body: { items: batch } }),
      );
      if (res.batchRequestId) references.push(str(res.batchRequestId));
    }
    return { dryRun: false, applied: true, references };
  }

  // Questions of the last ~2 weeks (the documented maximum range), every status.
  async function fetchQuestions(query: PageRequest = {}): Promise<Page<MarketplaceQuestion>> {
    const page = pageOf(query.cursor);
    const size = clamp(query.pageSize, 1, QUESTION_PAGE_MAX, QUESTION_PAGE_MAX);
    const endDate = now();
    const res = asRecord(
      await http.get(`qna/sellers/${seller}/questions/filter`, {
        query: {
          page,
          size,
          supplierId,
          startDate: endDate - QUESTION_WINDOW_MS,
          endDate,
        },
      }),
    );
    const items = asArray(res.content).map(asRecord).map(toQuestion);
    const totalPages = num(res.totalPages);
    return { items, nextCursor: page + 1 < totalPages ? String(page + 1) : undefined };
  }

  async function answerQuestion(answer: QuestionAnswer, options: WriteOptions = {}): Promise<WriteResult> {
    if (options.dryRun === true) return { dryRun: true, applied: false };
    const text = answer.answer.trim();
    if (text.length < TRENDYOL_ANSWER_MIN || text.length > TRENDYOL_ANSWER_MAX) {
      throw new Error(
        `Trendyol yanıtı ${TRENDYOL_ANSWER_MIN}–${TRENDYOL_ANSWER_MAX} karakter olmalı (şu an ${text.length}).`,
      );
    }
    const id = encodeURIComponent(answer.externalId);
    const res = asRecord(await http.post(`qna/sellers/${seller}/questions/${id}/answers`, { body: { text } }));
    return { dryRun: false, applied: true, references: res.answerId === undefined ? [] : [str(res.answerId)] };
  }

  const packagePath = (id: string) => `order/sellers/${seller}/shipment-packages/${encodeURIComponent(id)}`;
  const lineRefs = (lines: { lineId: string; quantity: number }[] | undefined) => {
    if (!lines?.length) throw new Error("Trendyol paket güncellemesi için sipariş satırları zorunlu.");
    return lines.map((l) => ({ lineId: Number(l.lineId), quantity: l.quantity }));
  };

  // Update Package Status: only Picking, then Invoiced (with the invoice number).
  async function updateOrderStatus(update: OrderStatusUpdate, options: WriteOptions = {}): Promise<WriteResult> {
    if (options.dryRun === true) return { dryRun: true, applied: false };
    if (update.status !== "Picking" && update.status !== "Invoiced") {
      throw new Error("Trendyol yalnızca Hazırlanıyor (Picking) ve Faturalandı (Invoiced) bildirimi kabul ediyor.");
    }
    const params = update.status === "Invoiced" && update.invoiceNumber ? { invoiceNumber: update.invoiceNumber } : {};
    await http.put(packagePath(update.externalId), {
      body: { lines: lineRefs(update.lines), params, status: update.status },
    });
    return { dryRun: false, applied: true, references: [update.externalId] };
  }

  async function changeCargoProvider(change: CargoProviderChange, options: WriteOptions = {}): Promise<WriteResult> {
    if (options.dryRun === true) return { dryRun: true, applied: false };
    if (!Object.hasOwn(TRENDYOL_CARGO_PROVIDERS, change.cargoProvider)) {
      throw new Error(`Trendyol kargo firması kodu tanınmıyor: ${change.cargoProvider}`);
    }
    await http.put(`${packagePath(change.externalId)}/cargo-providers`, {
      body: { cargoProvider: change.cargoProvider },
    });
    return { dryRun: false, applied: true, references: [change.externalId] };
  }

  async function sendInvoiceLink(invoice: InvoiceLink, options: WriteOptions = {}): Promise<WriteResult> {
    if (options.dryRun === true) return { dryRun: true, applied: false };
    if (!/^https:\/\//.test(invoice.url)) throw new Error("Fatura linki https:// ile başlamalı.");
    if (invoice.invoiceNumber && !TRENDYOL_INVOICE_NUMBER.test(invoice.invoiceNumber)) {
      throw new Error("Trendyol fatura numarası 3 harf/rakam ve 13 rakamdan oluşmalı (16 karakter).");
    }
    const body: Record<string, string | number> = {
      invoiceLink: invoice.url,
      shipmentPackageId: Number(invoice.externalId),
    };
    if (invoice.invoiceNumber) body.invoiceNumber = invoice.invoiceNumber;
    if (invoice.invoiceDate) body.invoiceDateTime = invoice.invoiceDate;
    await http.post(`sellers/${seller}/seller-invoice-links`, { body });
    return { dryRun: false, applied: true, references: [invoice.externalId] };
  }

  // Cancel Order Package Item: the lines go to UnSupplied; a partial cancel opens a new package.
  async function cancelOrderLines(cancel: OrderLinesCancel, options: WriteOptions = {}): Promise<WriteResult> {
    if (options.dryRun === true) return { dryRun: true, applied: false };
    await http.put(`${packagePath(cancel.externalId)}/items/unsupplied`, {
      body: { lines: lineRefs(cancel.lines), reasonId: CANCEL_REASON_IDS[cancel.reason] },
    });
    return { dryRun: false, applied: true, references: [cancel.externalId] };
  }

  async function fetchClaims(query: ClaimsQuery = {}): Promise<Page<MarketplaceClaim>> {
    const page = pageOf(query.cursor);
    const size = clamp(query.pageSize, 1, CLAIM_PAGE_MAX, CLAIM_PAGE_MAX);
    const endDate = query.to ?? now();
    const startDate = query.from ?? endDate - CLAIM_WINDOW_MS;
    const res = asRecord(
      await http.get(`order/sellers/${seller}/claims`, { query: { page, size, startDate, endDate } }),
    );
    const items = asArray(res.content).map(asRecord).map(toClaim);
    const totalPages = num(res.totalPages);
    return { items, nextCursor: page + 1 < totalPages ? String(page + 1) : undefined };
  }

  async function approveClaim(approval: ClaimApproval, options: WriteOptions = {}): Promise<WriteResult> {
    if (options.dryRun === true) return { dryRun: true, applied: false };
    if (approval.lineIds.length === 0) throw new Error("Onaylanacak iade satırı yok.");
    await http.put(`order/sellers/${seller}/claims/${encodeURIComponent(approval.externalId)}/items/approve`, {
      body: { claimLineItemIdList: approval.lineIds, params: {} },
    });
    return { dryRun: false, applied: true, references: [approval.externalId] };
  }

  // Current account statement: order-level rows (settlements), then the marketplace's own invoices
  // (otherfinancials DeductionInvoices). Cargo invoices are expanded into one CARGO entry per parcel.
  // Cursor: "s:<page>" for settlements, then "d:<page>" for deductions.
  async function fetchSettlements(query: SettlementsQuery = {}): Promise<Page<MarketplaceSettlement>> {
    const endDate = query.to ?? now();
    const startDate = query.from ?? endDate - TRENDYOL_SETTLEMENT_WINDOW_MS;
    if (endDate - startDate > TRENDYOL_SETTLEMENT_WINDOW_MS) {
      throw new Error("Trendyol hakediş sorgusu en fazla 15 günlük olabilir.");
    }
    const [phase, rawPage] = (query.cursor ?? "s:0").split(":");
    const page = Math.max(0, Number(rawPage) || 0);
    const common = { startDate, endDate, page, size: SETTLEMENT_PAGE_SIZE, supplierId };
    if (phase === "s") {
      const res = asRecord(
        await http.get(`finance/che/sellers/${seller}/settlements`, {
          query: { ...common, transactionTypes: SETTLEMENT_TYPES },
        }),
      );
      const items = asArray(res.content).map(asRecord).map(toSettlement);
      const more = page + 1 < num(res.totalPages);
      return { items, nextCursor: more ? `s:${page + 1}` : "d:0" };
    }
    const res = asRecord(
      await http.get(`finance/che/sellers/${seller}/otherfinancials`, {
        query: { ...common, transactionType: "DeductionInvoices" },
      }),
    );
    const items: MarketplaceSettlement[] = [];
    for (const row of asArray(res.content).map(asRecord)) {
      const deduction = toSettlement(row);
      items.push({ ...deduction, kind: "DEDUCTION" });
      if (isTrendyolCargoInvoice(deduction.type)) items.push(...(await cargoItems(deduction.externalId)));
    }
    const more = page + 1 < num(res.totalPages);
    return { items, nextCursor: more ? `d:${page + 1}` : undefined };
  }

  async function cargoItems(invoiceSerialNumber: string): Promise<MarketplaceSettlement[]> {
    const out: MarketplaceSettlement[] = [];
    for (let page = 0; page < CARGO_ITEM_PAGES_MAX; page++) {
      const res = asRecord(
        await http.get(`finance/che/sellers/${seller}/cargo-invoice/${encodeURIComponent(invoiceSerialNumber)}/items`, {
          query: { page, size: SETTLEMENT_PAGE_SIZE },
        }),
      );
      for (const item of asArray(res.content).map(asRecord)) {
        out.push({
          externalId: `${invoiceSerialNumber}:${str(item.parcelUniqueId)}`,
          kind: "CARGO",
          type: str(item.shipmentPackageType) || "Kargo",
          orderNumber: str(item.orderNumber) || undefined,
          description: item.desi === undefined ? undefined : `${num(item.desi)} desi`,
          amount: -Math.abs(num(item.amount)),
          currencyCode: "TRY",
          date: 0,
        });
      }
      if (page + 1 >= num(res.totalPages)) break;
    }
    return out;
  }

  return {
    code: "trendyol",
    capabilities: new Set(TRENDYOL_CAPABILITIES),
    fetchProducts,
    fetchOrders,
    updateStockPrice,
    fetchQuestions,
    answerQuestion,
    updateOrderStatus,
    changeCargoProvider,
    sendInvoiceLink,
    cancelOrderLines,
    fetchClaims,
    approveClaim,
    fetchSettlements,
  } as MarketplaceAdapter;
}

function toClaim(c: Record<string, unknown>): MarketplaceClaim {
  const lines: MarketplaceClaim["lines"] = [];
  const statuses: string[] = [];
  for (const item of asArray(c.items).map(asRecord)) {
    const orderLine = asRecord(item.orderLine);
    for (const ci of asArray(item.claimItems).map(asRecord)) {
      statuses.push(str(asRecord(ci.claimItemStatus).name));
      lines.push({
        lineId: str(ci.id),
        barcode: str(orderLine.barcode) || undefined,
        merchantSku: str(orderLine.merchantSku) || undefined,
        productName: str(orderLine.productName),
        quantity: 1,
        reason: str(asRecord(ci.customerClaimItemReason).name),
      });
    }
  }
  // The claim can be approved while any of its items waits for the seller.
  const rawStatus = statuses.find((s) => s === "WaitingInAction") ?? statuses[0] ?? "";
  return {
    externalId: str(c.id) || str(c.claimId),
    orderNumber: str(c.orderNumber),
    status: CLAIM_STATUS[rawStatus] ?? "OTHER",
    rawStatus,
    reason: lines[0]?.reason ?? "",
    createdAt: num(c.claimDate, 0),
    lines,
  };
}

function toSettlement(r: Record<string, unknown>): MarketplaceSettlement {
  const type = str(r.transactionType);
  const rate = r.commissionRate === undefined || r.commissionRate === null ? undefined : num(r.commissionRate);
  const commission =
    r.commissionAmount === undefined || r.commissionAmount === null ? undefined : Math.abs(num(r.commissionAmount));
  return {
    externalId: str(r.id),
    kind: SETTLEMENT_KIND[type] ?? "OTHER",
    type,
    orderNumber: str(r.orderNumber) || undefined,
    packageExternalId: str(r.shipmentPackageId) || undefined,
    barcode: str(r.barcode) || undefined,
    description: str(r.description) || undefined,
    amount: money(num(r.credit) - num(r.debt)),
    commissionRate: rate,
    commissionAmount: commission,
    sellerRevenue: r.sellerRevenue === undefined || r.sellerRevenue === null ? undefined : num(r.sellerRevenue),
    currencyCode: "TRY",
    date: num(r.transactionDate, 0),
  };
}

function toOrder(p: Record<string, unknown>): MarketplaceOrder {
  return {
    externalId: str(p.shipmentPackageId) || str(p.id),
    orderNumber: str(p.orderNumber),
    status: mapTrendyolStatus(str(p.shipmentPackageStatus) || str(p.status)),
    currencyCode: str(p.currencyCode) || "TRY",
    totalPrice: num(p.packageTotalPrice ?? p.totalPrice),
    grossAmount: num(p.packageGrossAmount ?? p.grossAmount),
    customerFirstName: str(p.customerFirstName),
    customerLastName: str(p.customerLastName),
    cargoProviderName: str(p.cargoProviderName),
    cargoTrackingNumber: str(p.cargoTrackingNumber),
    createdAt: num(p.orderDate, Date.now()),
    lines: asArray(p.lines)
      .map(asRecord)
      .map((l) => ({
        lineId: str(l.lineId) || undefined,
        barcode: str(l.barcode),
        merchantSku: str(l.stockCode) || str(l.merchantSku),
        productName: str(l.productName),
        quantity: num(l.quantity, 1),
        price: num(l.lineUnitPrice ?? l.price),
      })),
  };
}

function toQuestion(q: Record<string, unknown>): MarketplaceQuestion {
  const answer = str(asRecord(q.answer).text);
  return {
    externalId: str(q.id),
    text: str(q.text),
    productName: str(q.productName) || undefined,
    productExternalId: str(q.productMainId) || undefined,
    customerName: q.showUserName === true ? str(q.userName) || undefined : undefined,
    status: QUESTION_STATUS[str(q.status)] ?? "CLOSED",
    answer: answer || undefined,
    createdAt: num(q.creationDate, 0),
  };
}

function toInventoryItem(u: StockPriceUpdate) {
  if (!u.barcode) throw new Error("Trendyol stok/fiyat güncellemesi için barkod zorunlu.");
  const item: Record<string, string | number> = { barcode: u.barcode };
  if (u.stock !== undefined) item.quantity = u.stock;
  if (u.price !== undefined) {
    item.salePrice = money(u.price);
    item.listPrice = money(Math.max(u.listPrice ?? u.price, u.price));
  }
  return item;
}
