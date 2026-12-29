import type { PackageStatus } from "../../../src/types";
import { createHttpClient } from "../http";
import {
  asArray,
  asRecord,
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

// Amazon Selling Partner API for amazon.com.tr (docs/pazaryerleri/amazon.md, verified 2026-12-29).
// LWA refresh-token auth; no AWS SigV4 signing (no longer required). Merchant-fulfilled orders only.

export const AMAZON_EU_URL = "https://sellingpartnerapi-eu.amazon.com/";
export const AMAZON_LWA_URL = "https://api.amazon.com/auth/o2/";
export const AMAZON_TR_MARKETPLACE = "A33AVAJ2PDY3EV";

export const AMAZON_CAPABILITIES: readonly AdapterMethod[] = ["fetchProducts", "fetchOrders", "updateStockPrice"];

const LISTING_PAGE_MAX = 20;
const ORDER_PAGE_MAX = 100;
/** Orders of the last 7 days when the caller gives no start. */
const DEFAULT_ORDER_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const STATUS_MAP: Record<string, PackageStatus> = {
  PENDING_AVAILABILITY: "Created",
  PENDING: "Created",
  UNSHIPPED: "Created",
  PARTIALLY_SHIPPED: "Shipped",
  SHIPPED: "Shipped",
  CANCELLED: "Cancelled",
  UNFULFILLABLE: "Cancelled",
};

export const mapAmazonStatus = (status: string): PackageStatus => STATUS_MAP[status] ?? "Created";

export function createAmazonAdapter(config: AdapterConfig, deps: AdapterDeps = {}): MarketplaceAdapter {
  const { sellerId, clientId, clientSecret, refreshToken } = requireFields("amazon", config, [
    "sellerId",
    "clientId",
    "clientSecret",
    "refreshToken",
  ]);
  const marketplaceId = str(config.marketplaceId).trim() || AMAZON_TR_MARKETPLACE;
  const now = deps.now ?? Date.now;
  const lwa = createHttpClient({ baseUrl: AMAZON_LWA_URL, maxRetries: 0, ...deps });
  let token: { value: string; expiresAt: number } | undefined;

  async function accessToken(): Promise<string> {
    if (token && token.expiresAt > now() + 60_000) return token.value;
    const form = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
    });
    const res = asRecord(
      await lwa.post("token", {
        rawBody: form.toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
      }),
    );
    const value = str(res.access_token);
    if (!value) throw new Error("Amazon erişim belirteci alınamadı.");
    token = { value, expiresAt: now() + num(res.expires_in, 3600) * 1000 };
    return value;
  }

  const sp = createHttpClient({ baseUrl: AMAZON_EU_URL, ...deps });
  const call = async <T>(method: "GET" | "PATCH", path: string, opts: Parameters<typeof sp.request>[2] = {}) =>
    sp.request<T>(method, path, { ...opts, headers: { ...opts?.headers, "x-amz-access-token": await accessToken() } });
  const seller = encodeURIComponent(sellerId);

  async function fetchProducts(query: PageRequest = {}): Promise<Page<MarketplaceProduct>> {
    const pageSize = clamp(query.pageSize, 1, LISTING_PAGE_MAX, LISTING_PAGE_MAX);
    const res = asRecord(
      await call("GET", `listings/2021-08-01/items/${seller}`, {
        query: {
          marketplaceIds: marketplaceId,
          includedData: "summaries,offers,fulfillmentAvailability",
          pageSize,
          pageToken: query.cursor,
        },
      }),
    );
    const items = asArray(res.items)
      .map(asRecord)
      .map((item): MarketplaceProduct => {
        const summary = asRecord(asArray(item.summaries).map(asRecord)[0]);
        const offer = asRecord(asArray(item.offers).map(asRecord)[0]);
        const stock = asArray(item.fulfillmentAvailability)
          .map(asRecord)
          .find((f) => str(f.fulfillmentChannelCode) === "DEFAULT");
        return {
          externalId: str(item.sku),
          // Listings carry no barcode; products are matched by SKU.
          barcode: "",
          merchantSku: str(item.sku),
          title: str(summary.itemName) || str(item.sku),
          price: num(asRecord(offer.price).amount),
          stock: num(stock?.quantity),
        };
      });
    const next = str(asRecord(res.pagination).nextToken);
    return { items, nextCursor: next || undefined };
  }

  async function fetchOrders(query: OrdersQuery = {}): Promise<Page<MarketplaceOrder>> {
    const from = query.from ?? now() - DEFAULT_ORDER_WINDOW_MS;
    const res = asRecord(
      await call("GET", "orders/2026-01-01/orders", {
        query: {
          marketplaceIds: marketplaceId,
          // Exactly one of createdAfter / lastUpdatedAfter (docs: searchOrders).
          lastUpdatedAfter: new Date(from).toISOString(),
          lastUpdatedBefore: query.to === undefined ? undefined : new Date(query.to).toISOString(),
          fulfilledBy: "MERCHANT",
          includedData: "BUYER",
          maxResultsPerPage: clamp(query.pageSize, 1, ORDER_PAGE_MAX, ORDER_PAGE_MAX),
          paginationToken: query.cursor,
        },
      }),
    );
    let items = asArray(res.orders).map(asRecord).map(toOrder);
    if (query.status) items = items.filter((o) => o.status === query.status);
    const next = str(asRecord(res.pagination).nextToken);
    return { items, nextCursor: next || undefined };
  }

  async function updateStockPrice(updates: StockPriceUpdate[], options: WriteOptions = {}): Promise<WriteResult> {
    // Dry runs never touch Amazon, so the SKU check only runs for real writes.
    if (options.dryRun === true) return { dryRun: true, applied: false };
    const patches = updates.map((u) => {
      const sku = (u.merchantSku ?? u.externalId ?? "").trim();
      if (!sku) throw new Error(`Amazon güncellemesi için SKU zorunlu (barkod ${u.barcode}).`);
      const ops: Record<string, unknown>[] = [];
      if (u.stock !== undefined) {
        ops.push({
          op: "merge",
          path: "/attributes/fulfillment_availability",
          value: [{ fulfillment_channel_code: "DEFAULT", quantity: Math.max(0, Math.floor(u.stock)) }],
        });
      }
      if (u.price !== undefined) {
        ops.push({
          op: "merge",
          path: "/attributes/purchasable_offer",
          value: [
            {
              currency: "TRY",
              audience: "ALL",
              marketplace_id: marketplaceId,
              our_price: [{ schedule: [{ value_with_tax: money(u.price) }] }],
            },
          ],
        });
      }
      return { sku, ops };
    });
    const references: string[] = [];
    let applied = false;
    for (const { sku, ops } of patches) {
      if (ops.length === 0) continue;
      const path = `listings/2021-08-01/items/${seller}/${encodeURIComponent(sku)}`;
      // The patch needs the listing's product type.
      const item = asRecord(await call("GET", path, { query: { marketplaceIds: marketplaceId } }));
      const productType = str(asRecord(asArray(item.summaries)[0]).productType);
      if (!productType) throw new Error(`Amazon ürün türü bulunamadı (SKU ${sku}).`);
      const res = asRecord(
        await call("PATCH", path, { query: { marketplaceIds: marketplaceId }, body: { productType, patches: ops } }),
      );
      if (str(res.status) !== "ACCEPTED") {
        const issue = asRecord(asArray(res.issues)[0]);
        throw new Error(`Amazon ${sku} güncellemesini kabul etmedi: ${str(issue.message) || str(res.status)}`);
      }
      applied = true;
      if (res.submissionId) references.push(str(res.submissionId));
    }
    return { dryRun: false, applied, references };
  }

  return {
    code: "amazon",
    capabilities: new Set(AMAZON_CAPABILITIES),
    fetchProducts,
    fetchOrders,
    updateStockPrice,
    ...unsupported("amazon", [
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

function toOrder(o: Record<string, unknown>): MarketplaceOrder {
  const name = splitName(str(asRecord(o.buyer).buyerName));
  const lines = asArray(o.orderItems)
    .map(asRecord)
    .map((i) => {
      const product = asRecord(i.product);
      return {
        lineId: str(i.orderItemId),
        barcode: "",
        merchantSku: str(product.sellerSku),
        productName: str(product.title) || str(product.sellerSku),
        quantity: num(i.quantityOrdered, 1),
        price: num(asRecord(asRecord(product.price).unitPrice).amount),
      };
    });
  const total = asRecord(asRecord(o.proceeds).grandTotal);
  const created = Date.parse(str(o.createdTime));
  return {
    externalId: str(o.orderId),
    orderNumber: str(o.orderId),
    status: mapAmazonStatus(str(asRecord(o.fulfillment).fulfillmentStatus)),
    currencyCode: str(total.currencyCode) || "TRY",
    totalPrice: num(total.amount, money(lines.reduce((s, l) => s + l.price * l.quantity, 0))),
    customerFirstName: name.first || undefined,
    customerLastName: name.last || undefined,
    createdAt: Number.isNaN(created) ? 0 : created,
    lines,
  };
}
