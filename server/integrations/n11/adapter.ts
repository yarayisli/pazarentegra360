import type { PackageStatus } from "../../../src/types";
import { createHttpClient } from "../http";
import {
  asArray,
  asRecord,
  chunk,
  clamp,
  money,
  num,
  pageOf,
  requireFields,
  splitName,
  str,
  unsupported,
  type AdapterConfig,
  type AdapterDeps,
} from "../common";
import type {
  AdapterMethod,
  ClaimApproval,
  ClaimStatus,
  ClaimsQuery,
  InvoiceLink,
  MarketplaceAdapter,
  MarketplaceClaim,
  MarketplaceOrder,
  OrderStatusUpdate,
  MarketplaceProduct,
  MarketplaceQuestion,
  OrdersQuery,
  Page,
  PageRequest,
  QuestionAnswer,
  QuestionsQuery,
  StockPriceUpdate,
  WriteOptions,
  WriteResult,
} from "../types";
import { soapEnvelope, stripPrefixes, xmlBlocks, xmlText } from "./soap";

// n11 REST API (docs/pazaryerleri/n11.md). Verified against developer.n11.com on 2026-12-18.

export const N11_BASE_URL = "https://api.n11.com/";
export const N11_INTEGRATOR = "PazarEntegra360";

/** product-query: size max 250. */
const PRODUCT_PAGE_MAX = 250;
/** shipmentPackages: size max 100. */
const ORDER_PAGE_MAX = 100;
/** price-stock-update: max 1000 SKUs per request. */
const SKU_BATCH = 1000;

/** Product Q&A runs on the SOAP ProductService (ürün soru-cevap servisi). */
export const N11_SOAP_URL = `${N11_BASE_URL}ws/`;
const PRODUCT_SERVICE = "productService/";
/** Fatura linki gönderme: SellerInvoiceService (WSDL ws/SellerInvoiceService.wsdl). */
const SELLER_INVOICE_SERVICE = "sellerInvoiceService/";
/** İade talepleri: ReturnService (WSDL ws/ReturnService.wsdl), 20 claims per page. */
const RETURN_SERVICE = "returnService/";
const CLAIM_WINDOW_DAYS = 30;
/** SaveLinkSellerInvoice: https, ending in pdf, png or jpeg, at most 2048 characters. */
export const N11_INVOICE_URL = /^https:\/\/\S+\.(pdf|png|jpeg)$/i;
export const N11_INVOICE_URL_MAX = 2048;
/** "Ürün soruları dakikada 1 kez listelenebilmektedir": one page per call, callers keep a minute apart. */
export const N11_QUESTION_LIST_INTERVAL_MS = 60_000;
const QUESTION_PAGE_SIZE = 100;
const QUESTION_WINDOW_DAYS = 14;
/** SaveProductAnswer: 1–2048 characters, and a question can be answered only once. */
export const N11_ANSWER_MAX = 2048;

export const N11_CAPABILITIES: readonly AdapterMethod[] = [
  "fetchProducts",
  "fetchOrders",
  "updateStockPrice",
  "fetchQuestions",
  "answerQuestion",
  "updateOrderStatus",
  "sendInvoiceLink",
  "fetchClaims",
  "approveClaim",
];

// ClaimReturnList statuses. PENDING/PENDED: the seller deferred it and can still decide.
const CLAIM_STATUS: Record<string, ClaimStatus> = {
  REQUESTED: "WAITING",
  PENDING: "WAITING",
  PENDED: "WAITING",
  APPROVAL_WAITING: "WAITING",
  APPROVED: "ACCEPTED",
  MANUAL_REFUND: "ACCEPTED",
  DENIED: "REJECTED",
  CANCELLED: "CANCELLED",
};

const FROM_N11: Record<string, PackageStatus> = {
  Created: "Created",
  Picking: "Picking",
  Unpacked: "Picking",
  Shipped: "Shipped",
  Delivered: "Delivered",
  Cancelled: "Cancelled",
  UnSupplied: "Cancelled",
};

// Our statuses that n11's status filter accepts as-is.
const N11_FILTERABLE = new Set<PackageStatus>(["Created", "Picking", "Shipped", "Cancelled", "Delivered"]);

export const mapN11Status = (status: string): PackageStatus => FROM_N11[status] ?? "Created";

export class N11TaskRejectedError extends Error {
  constructor(readonly reasons: string[]) {
    super(`n11 fiyat/stok görevi reddedildi: ${reasons.join("; ") || "neden belirtilmedi"}`);
    this.name = "N11TaskRejectedError";
  }
}

export class N11SoapError extends Error {
  constructor(
    readonly operation: string,
    readonly errorCode: string,
    message: string,
  ) {
    super(`n11 ${operation} başarısız: ${message || errorCode || "neden belirtilmedi"}`);
    this.name = "N11SoapError";
  }
}

/** n11 SOAP dates are DD/MM/YYYY in Turkish time (UTC+3, no daylight saving). */
export function n11Date(ms: number): string {
  const d = new Date(ms + 3 * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
}

export function createN11Adapter(config: AdapterConfig, deps: AdapterDeps = {}): MarketplaceAdapter {
  const { appKey, appSecret } = requireFields("n11", config, ["appKey", "appSecret"]);
  const http = createHttpClient({
    baseUrl: N11_BASE_URL,
    // Docs: "Authorization no auth", appKey/appSecret go in headers.
    headers: { appkey: appKey, appsecret: appSecret },
    // shipmentPackages allows 600 req/min; product services publish no limit, stay conservative.
    rateLimit: { requestsPerSecond: 5, burst: 5 },
    ...deps,
  });
  // SOAP credentials travel in the envelope, not in headers.
  const soap = createHttpClient({ baseUrl: N11_SOAP_URL, rateLimit: { requestsPerSecond: 1, burst: 1 }, ...deps });
  const now = deps.now ?? Date.now;
  const auth = { appKey, appSecret };

  async function call(
    operation: string,
    body: Record<string, Parameters<typeof soapEnvelope>[1][string]>,
    service = PRODUCT_SERVICE,
  ) {
    const text = await soap.post<unknown>(service, {
      rawBody: soapEnvelope(operation, { auth, ...body }),
      headers: { "Content-Type": "text/xml; charset=utf-8", Accept: "text/xml", SOAPAction: '""' },
    });
    const xml = stripPrefixes(typeof text === "string" ? text : "");
    const [result] = xmlBlocks(xml, "result");
    if (xmlText(result ?? "", "status") !== "success") {
      throw new N11SoapError(operation, xmlText(result ?? xml, "errorCode"), xmlText(result ?? xml, "errorMessage"));
    }
    return xml;
  }

  async function fetchProducts(query: PageRequest = {}): Promise<Page<MarketplaceProduct>> {
    const page = pageOf(query.cursor);
    const size = clamp(query.pageSize, 1, PRODUCT_PAGE_MAX, 100);
    const res = asRecord(await http.get("ms/product-query", { query: { page, size } }));
    const content = asArray(res.content).map(asRecord);
    const items = content.map((p): MarketplaceProduct => ({
      externalId: str(p.n11ProductId),
      barcode: str(p.barcode),
      merchantSku: str(p.stockCode),
      title: str(p.title),
      price: num(p.salePrice),
      listPrice: p.listPrice === undefined ? undefined : num(p.listPrice),
      stock: num(p.quantity),
    }));
    const totalPages = num(res.totalPages);
    const hasNext = content.length > 0 && page + 1 < totalPages;
    return { items, nextCursor: hasNext ? String(page + 1) : undefined };
  }

  async function fetchOrders(query: OrdersQuery = {}): Promise<Page<MarketplaceOrder>> {
    // n11 cannot filter by our other statuses; asking for them would return everything.
    if (query.status && !N11_FILTERABLE.has(query.status)) return { items: [] };
    const page = pageOf(query.cursor);
    const size = clamp(query.pageSize, 1, ORDER_PAGE_MAX, 50);
    const res = asRecord(
      await http.get("rest/delivery/v1/shipmentPackages", {
        query: {
          page,
          size,
          status: query.status,
          startDate: query.from,
          endDate: query.to,
          orderByDirection: "DESC",
        },
      }),
    );
    const items = asArray(res.content).map(asRecord).map(toOrder);
    const totalPages = num(res.totalPages);
    return { items, nextCursor: page + 1 < totalPages ? String(page + 1) : undefined };
  }

  async function updateStockPrice(updates: StockPriceUpdate[], options: WriteOptions = {}): Promise<WriteResult> {
    // Dry runs never touch n11, so the stock-code check only runs for real writes.
    if (options.dryRun === true) return { dryRun: true, applied: false };
    const skus = updates.map(toSku);
    if (skus.length === 0) return { dryRun: false, applied: false };
    const references: string[] = [];
    for (const batch of chunk(skus, SKU_BATCH)) {
      const res = asRecord(
        await http.post("ms/product/tasks/price-stock-update", {
          body: { payload: { integrator: N11_INTEGRATOR, skus: batch } },
        }),
      );
      if (str(res.status) === "REJECT") throw new N11TaskRejectedError(asArray(res.reasons).map(str));
      if (res.id !== undefined) references.push(str(res.id));
    }
    return { dryRun: false, applied: true, references };
  }

  // OPEN (waiting) questions by default, or CLOSED (answered) ones, from the last two weeks.
  async function fetchQuestions(query: QuestionsQuery = {}): Promise<Page<MarketplaceQuestion>> {
    const page = pageOf(query.cursor);
    const pageSize = clamp(query.pageSize, 1, QUESTION_PAGE_SIZE, QUESTION_PAGE_SIZE);
    const end = now();
    const xml = await call("GetProductQuestionListRequest", {
      productQuestionSearch: {
        status: query.status === "ANSWERED" ? "CLOSED" : "OPEN",
        startDate: n11Date(end - QUESTION_WINDOW_DAYS * 24 * 60 * 60 * 1000),
        endDate: n11Date(end),
      },
      pagingData: { currentPage: page, pageSize },
    });
    const items = xmlBlocks(xml, "productQuestion").map((q): MarketplaceQuestion => {
      const answer = xmlText(q, "answer");
      return {
        externalId: xmlText(q, "id"),
        text: xmlText(q, "question"),
        productExternalId: xmlText(q, "productId") || undefined,
        productName: xmlText(q, "productTitle") || undefined,
        status: query.status === "ANSWERED" || answer ? "ANSWERED" : "WAITING",
        answer: answer || undefined,
        // The list carries no question date; the sync keeps the first time it saw the question.
        createdAt: 0,
      };
    });
    const paging = xmlBlocks(xml, "pagingData").at(-1) ?? "";
    const pageCount = num(Number(xmlText(paging, "pageCount")));
    return { items, nextCursor: page + 1 < pageCount ? String(page + 1) : undefined };
  }

  async function answerQuestion(answer: QuestionAnswer, options: WriteOptions = {}): Promise<WriteResult> {
    if (options.dryRun === true) return { dryRun: true, applied: false };
    const text = answer.answer.trim();
    if (text.length < 1 || text.length > N11_ANSWER_MAX) {
      throw new Error(`n11 yanıtı 1–${N11_ANSWER_MAX} karakter olmalı (şu an ${text.length}).`);
    }
    await call("SaveProductAnswerRequest", { productQuestionId: answer.externalId, answer: text });
    return { dryRun: false, applied: true, references: [answer.externalId] };
  }

  // Sipariş Kalemlerini Güncelleme: only "Picking" (approval) is supported, for Created lines.
  async function updateOrderStatus(update: OrderStatusUpdate, options: WriteOptions = {}): Promise<WriteResult> {
    if (options.dryRun === true) return { dryRun: true, applied: false };
    if (update.status !== "Picking") {
      throw new Error("n11 yalnızca Hazırlanıyor (Picking) bildirimi kabul ediyor.");
    }
    if (!update.lines?.length) throw new Error("n11 güncellemesi için sipariş satırları zorunlu.");
    const res = asRecord(
      await http.put("rest/order/v1/update", {
        body: { lines: update.lines.map((l) => ({ lineId: Number(l.lineId) })), status: "Picking" },
      }),
    );
    const failed = asArray(res.content)
      .map(asRecord)
      .filter((r) => str(r.status) !== "SUCCESS");
    if (failed.length > 0) {
      throw new Error(`n11 satır güncellemesi reddedildi: ${failed.map((r) => str(r.reasons)).join("; ")}`);
    }
    return { dryRun: false, applied: true, references: update.lines.map((l) => l.lineId) };
  }

  // Only one active link per order; sending again replaces the previous one.
  async function sendInvoiceLink(invoice: InvoiceLink, options: WriteOptions = {}): Promise<WriteResult> {
    if (options.dryRun === true) return { dryRun: true, applied: false };
    if (!N11_INVOICE_URL.test(invoice.url) || invoice.url.length > N11_INVOICE_URL_MAX) {
      throw new Error("n11 fatura linki https olmalı ve .pdf, .png ya da .jpeg ile bitmeli (en fazla 2048 karakter).");
    }
    await call(
      "SaveLinkSellerInvoiceRequest",
      {
        url: invoice.url,
        orderNumber: invoice.orderNumber,
        // "Timestamp (milliseconds) ve GMT +3"
        invoiceDateTime: invoice.invoiceDate === undefined ? undefined : invoice.invoiceDate,
        invoiceNumber: invoice.invoiceNumber || undefined,
      },
      SELLER_INVOICE_SERVICE,
    );
    return { dryRun: false, applied: true, references: [invoice.orderNumber] };
  }

  async function fetchClaims(query: ClaimsQuery = {}): Promise<Page<MarketplaceClaim>> {
    const page = pageOf(query.cursor);
    const end = query.to ?? now();
    const start = query.from ?? end - CLAIM_WINDOW_DAYS * 24 * 60 * 60 * 1000;
    const xml = await call(
      "ClaimReturnListRequest",
      {
        searchData: { status: "ALL", period: { startDate: n11Date(start), endDate: n11Date(end) } },
        pagingData: { currentPage: page },
      },
      RETURN_SERVICE,
    );
    const items = xmlBlocks(xml, "claimReturn").map((c): MarketplaceClaim => {
      const rawStatus = xmlText(c, "status");
      const reason = xmlText(c, "returnReasonDescription") || xmlText(c, "returnReasonType");
      const id = xmlText(c, "claimReturnId");
      return {
        externalId: id,
        orderNumber: xmlText(c, "orderNumber"),
        status: CLAIM_STATUS[rawStatus] ?? "OTHER",
        rawStatus,
        reason,
        createdAt: parseN11Date(xmlText(c, "requestDate")),
        lines: [
          {
            // One claim is one product; approving takes the claim id.
            lineId: id,
            productExternalId: xmlText(c, "productId") || undefined,
            productName: xmlText(c, "productName"),
            quantity: Math.max(1, Number(xmlText(c, "quantity")) || 1),
            reason,
          },
        ],
      };
    });
    const paging = xmlBlocks(xml, "pagingData").at(-1) ?? "";
    const pageCount = num(Number(xmlText(paging, "pageCount")));
    return { items, nextCursor: page + 1 < pageCount ? String(page + 1) : undefined };
  }

  async function approveClaim(approval: ClaimApproval, options: WriteOptions = {}): Promise<WriteResult> {
    if (options.dryRun === true) return { dryRun: true, applied: false };
    await call("ClaimReturnApproveRequest", { claimReturnId: approval.externalId }, RETURN_SERVICE);
    return { dryRun: false, applied: true, references: [approval.externalId] };
  }

  return {
    code: "n11",
    capabilities: new Set(N11_CAPABILITIES),
    fetchProducts,
    fetchOrders,
    updateStockPrice,
    fetchQuestions,
    answerQuestion,
    updateOrderStatus,
    sendInvoiceLink,
    fetchClaims,
    approveClaim,
    ...unsupported("n11", ["fetchSettlements", "changeCargoProvider", "cancelOrderLines"]),
  } as MarketplaceAdapter;
}

/** n11 SOAP dates come as DD/MM/YYYY or ISO (xs:date); 0 when unreadable. */
export function parseN11Date(v: string): number {
  const dmy = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(v);
  if (dmy) return Date.UTC(Number(dmy[3]), Number(dmy[2]) - 1, Number(dmy[1])) - 3 * 60 * 60 * 1000;
  const t = Date.parse(v);
  return Number.isNaN(t) ? 0 : t;
}

function toOrder(p: Record<string, unknown>): MarketplaceOrder {
  const histories = asArray(p.packageHistories)
    .map(asRecord)
    .map((h) => num(h.createdDate))
    .filter((t) => t > 0);
  const name = splitName(str(p.customerfullName));
  return {
    // `id` is null for location-based deliveries; fall back to the order number.
    externalId: str(p.id) || str(p.orderNumber),
    orderNumber: str(p.orderNumber),
    status: mapN11Status(str(p.shipmentPackageStatus)),
    currencyCode: "TRY",
    totalPrice: num(p.totalAmount),
    customerFirstName: name.first,
    customerLastName: name.last,
    cargoProviderName: str(p.cargoProviderName),
    cargoTrackingNumber: str(p.cargoTrackingNumber),
    createdAt: histories.length ? Math.min(...histories) : num(p.lastModifiedDate, Date.now()),
    lines: asArray(p.lines)
      .map(asRecord)
      .map((l) => ({
        lineId: str(l.orderLineId) || undefined,
        barcode: str(l.barcode),
        merchantSku: str(l.stockCode),
        productName: str(l.productName),
        quantity: num(l.quantity, 1),
        price: num(l.price),
        commissionRate: effectiveCommission(l),
      })),
  };
}

// "Effective commission rate: commissionRate minus sellerCampaignCommissionRate" (order listing docs).
function effectiveCommission(l: Record<string, unknown>): number | undefined {
  if (l.commissionRate === undefined || l.commissionRate === null) return undefined;
  return num(l.commissionRate) - num(l.sellerCampaignCommissionRate);
}

function toSku(u: StockPriceUpdate) {
  const stockCode = u.merchantSku?.trim();
  if (!stockCode) throw new Error(`n11 güncellemesi için stok kodu zorunlu (barkod ${u.barcode}).`);
  const sku: Record<string, string | number> = { stockCode };
  if (u.stock !== undefined) sku.quantity = u.stock;
  if (u.price !== undefined) {
    // listPrice and salePrice must be sent together and listPrice >= salePrice.
    sku.salePrice = money(u.price);
    sku.listPrice = money(Math.max(u.listPrice ?? u.price, u.price));
    sku.currencyType = "TL";
  }
  return sku;
}
