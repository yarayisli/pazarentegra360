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
  OrdersQuery,
  Page,
  PageRequest,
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

const CAPABILITIES: AdapterMethod[] = ["fetchProducts", "fetchOrders", "updateStockPrice"];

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

  return {
    code: "trendyol",
    capabilities: new Set(CAPABILITIES),
    fetchProducts,
    fetchOrders,
    updateStockPrice,
    ...unsupported("trendyol", [
      "updateOrderStatus",
      "fetchQuestions",
      "answerQuestion",
      "fetchClaims",
      "fetchSettlements",
    ]),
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
