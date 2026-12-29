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
  requireFields,
  splitName,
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

// Hepsiburada Listing + OMS services (docs/pazaryerleri/hepsiburada.md).
// UNVERIFIED: developers.hepsiburada.com could not be read when this was written, so hosts,
// paths and field names come from secondary sources. Check them against the seller's
// developer portal before the first live write; parsers below accept the known variants.

export const HB_LISTING_URL = "https://listing-external.hepsiburada.com/";
export const HB_LISTING_SIT_URL = "https://listing-external-sit.hepsiburada.com/";
export const HB_OMS_URL = "https://oms-external.hepsiburada.com/";
export const HB_OMS_SIT_URL = "https://oms-external-sit.hepsiburada.com/";

const PAGE_MAX = 100;
const UPLOAD_BATCH = 1000;

export const HB_CAPABILITIES: readonly AdapterMethod[] = ["fetchProducts", "fetchOrders", "updateStockPrice"];

const STATUS_MAP: Record<string, PackageStatus> = {
  Open: "Created",
  Unpacked: "Created",
  Packaged: "Picking",
  ReadyToShip: "Picking",
  Invoiced: "Invoiced",
  InTransit: "Shipped",
  Shipped: "Shipped",
  Delivered: "Delivered",
  Undelivered: "UnDelivered",
  CancelledByMerchant: "Cancelled",
  CancelledByCustomer: "Cancelled",
  CancelledBySap: "Cancelled",
  Cancelled: "Cancelled",
  Returned: "Returned",
};

/** Safety stop for order paging (50 rows per page). */
const MAX_ORDER_PAGES = 200;

export const mapHepsiburadaStatus = (status: string): PackageStatus => STATUS_MAP[status] ?? "Created";

/** Offset cursor: the next offset as a string. */
const offsetOf = (cursor?: string) => {
  const n = cursor ? Number(cursor) : 0;
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
};

export function createHepsiburadaAdapter(config: AdapterConfig, deps: AdapterDeps = {}): MarketplaceAdapter {
  const { merchantId, serviceKey } = requireFields("hepsiburada", config, ["merchantId", "serviceKey"]);
  const sit = config.testMode === true;
  const common = {
    headers: { "User-Agent": str(config.integratorName) || "PazarEntegra360" },
    authorization: () => basicAuth(merchantId, serviceKey),
    rateLimit: { requestsPerSecond: 3, burst: 3 },
    ...deps,
  };
  const listing = createHttpClient({ baseUrl: sit ? HB_LISTING_SIT_URL : HB_LISTING_URL, ...common });
  const oms = createHttpClient({ baseUrl: sit ? HB_OMS_SIT_URL : HB_OMS_URL, ...common });
  // The listing host only accepts lowercase `merchantid` in the path.
  const merchant = encodeURIComponent(merchantId);

  async function fetchProducts(query: PageRequest = {}): Promise<Page<MarketplaceProduct>> {
    const offset = offsetOf(query.cursor);
    const limit = clamp(query.pageSize, 1, PAGE_MAX, PAGE_MAX);
    const res = asRecord(await listing.get(`listings/merchantid/${merchant}`, { query: { offset, limit } }));
    const rows = asArray(res.listings).map(asRecord);
    const items = rows.map((l): MarketplaceProduct => ({
      externalId: str(l.hepsiburadaSku) || str(l.merchantSku),
      // Listings carry no barcode; products are matched by merchantSku instead.
      barcode: str(l.barcode),
      merchantSku: str(l.merchantSku),
      title: str(l.productName) || str(l.merchantSku),
      price: num(l.price),
      stock: num(l.availableStock),
    }));
    const total = num(res.totalCount, offset + rows.length);
    const next = offset + rows.length;
    return { items, nextCursor: rows.length > 0 && next < total ? String(next) : undefined };
  }

  async function fetchOrders(query: OrdersQuery = {}): Promise<Page<MarketplaceOrder>> {
    // OMS returns one row per order line, so an order's lines can fall across two pages.
    // All pages are read before grouping; the result is a single page.
    const limit = clamp(query.pageSize, 1, PAGE_MAX, 50);
    const rows: Record<string, unknown>[] = [];
    let offset = offsetOf(query.cursor);
    for (let i = 0; i < MAX_ORDER_PAGES; i++) {
      const res = await oms.get(`orders/merchantid/${merchant}`, { query: { offset, limit } });
      const body = asRecord(res);
      const page = (Array.isArray(res) ? res : asArray(body.items ?? body.data)).map(asRecord);
      rows.push(...page);
      offset += page.length;
      if (page.length === 0 || offset >= num(body.totalCount, offset)) break;
    }
    let items = groupOrders(rows);
    if (query.status) items = items.filter((o) => o.status === query.status);
    if (query.from !== undefined) items = items.filter((o) => o.createdAt >= query.from!);
    if (query.to !== undefined) items = items.filter((o) => o.createdAt <= query.to!);
    return { items };
  }

  async function updateStockPrice(updates: StockPriceUpdate[], options: WriteOptions = {}): Promise<WriteResult> {
    // Dry runs never touch Hepsiburada, so the SKU check only runs for real writes.
    if (options.dryRun === true) return { dryRun: true, applied: false };
    const stock = updates.filter((u) => u.stock !== undefined).map((u) => ({ ...ids(u), availableStock: u.stock }));
    const price = updates.filter((u) => u.price !== undefined).map((u) => ({ ...ids(u), price: money(u.price!) }));
    if (stock.length === 0 && price.length === 0) return { dryRun: false, applied: false };
    const references: string[] = [];
    for (const batch of chunk(stock, UPLOAD_BATCH)) {
      const res = asRecord(await listing.post(`listings/merchantid/${merchant}/stock-uploads`, { body: batch }));
      if (res.id !== undefined) references.push(`stock:${str(res.id)}`);
    }
    for (const batch of chunk(price, UPLOAD_BATCH)) {
      const res = asRecord(await listing.post(`listings/merchantid/${merchant}/price-uploads`, { body: batch }));
      if (res.id !== undefined) references.push(`price:${str(res.id)}`);
    }
    return { dryRun: false, applied: true, references };
  }

  return {
    code: "hepsiburada",
    capabilities: new Set(HB_CAPABILITIES),
    fetchProducts,
    fetchOrders,
    updateStockPrice,
    ...unsupported("hepsiburada", [
      "updateOrderStatus",
      "fetchQuestions",
      "answerQuestion",
      "fetchClaims",
      "fetchSettlements",
      "changeCargoProvider",
      "sendInvoiceLink",
      "cancelOrderLines",
      "approveClaim",
    ]),
  } as MarketplaceAdapter;
}

function ids(u: StockPriceUpdate) {
  const merchantSku = u.merchantSku?.trim();
  if (!merchantSku && !u.externalId) {
    throw new Error(`Hepsiburada güncellemesi için satıcı stok kodu zorunlu (barkod ${u.barcode}).`);
  }
  const out: Record<string, string> = {};
  if (u.externalId) out.hepsiburadaSku = u.externalId;
  if (merchantSku) out.merchantSku = merchantSku;
  return out;
}

// OMS returns order line items; one MarketplaceOrder per order number.
function groupOrders(rows: Record<string, unknown>[]): MarketplaceOrder[] {
  const byNumber = new Map<string, MarketplaceOrder>();
  for (const r of rows) {
    const orderNumber = str(r.orderNumber) || str(r.OrderNumber);
    if (!orderNumber) continue;
    let order = byNumber.get(orderNumber);
    if (!order) {
      const name = splitName(str(r.customerName) || str(asRecord(r.customer).name));
      const date = Date.parse(str(r.orderDate));
      order = {
        externalId: orderNumber,
        orderNumber,
        status: mapHepsiburadaStatus(str(r.status)),
        currencyCode: str(asRecord(r.totalPrice).currency) || "TRY",
        totalPrice: 0,
        customerFirstName: name.first,
        customerLastName: name.last,
        createdAt: Number.isNaN(date) ? num(r.orderDate, Date.now()) : date,
        lines: [],
      };
      byNumber.set(orderNumber, order);
    }
    const quantity = num(r.quantity, 1);
    const unit = num(r.unitPrice ?? r.price, num(r.totalPrice) / (quantity || 1));
    order.lines.push({
      barcode: str(r.barcode),
      merchantSku: str(r.merchantSku) || str(r.merchantSKU),
      productName: str(r.productName) || str(r.name),
      quantity,
      price: unit,
    });
    order.totalPrice = money(order.totalPrice + num(r.totalPrice, unit * quantity));
  }
  return [...byNumber.values()];
}
