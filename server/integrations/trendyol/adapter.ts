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
  unsupported,
  type AdapterConfig,
  type AdapterDeps,
} from "../common";
import type {
  AdapterMethod,
  MarketplaceAdapter,
  MarketplaceOrder,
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

const CAPABILITIES: AdapterMethod[] = [
  "fetchProducts",
  "fetchOrders",
  "updateStockPrice",
  "fetchQuestions",
  "answerQuestion",
];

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

  return {
    code: "trendyol",
    capabilities: new Set(CAPABILITIES),
    fetchProducts,
    fetchOrders,
    updateStockPrice,
    fetchQuestions,
    answerQuestion,
    ...unsupported("trendyol", ["updateOrderStatus", "fetchClaims", "fetchSettlements"]),
  } as MarketplaceAdapter;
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
