import type { PackageStatus } from "../../../src/types";
import { createHttpClient } from "../http";
import {
  asArray,
  asRecord,
  clamp,
  money,
  num,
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

// ikas Admin API v1 (docs/pazaryerleri/ikas.md, ikas.dev, verified 2026-12-29). ikas is the seller's
// own store: there is no commission, no customer question API and no return approval flow.

export const IKAS_GRAPHQL_URL = "https://api.myikas.com/api/v1/admin/";

export const IKAS_CAPABILITIES: readonly AdapterMethod[] = ["fetchProducts", "fetchOrders", "updateStockPrice"];

/** Store name as in `<name>.myikas.com`; anything else would send the secret to another host. */
export const IKAS_STORE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const PAGE_MAX = 200; // PaginationInput.limit maximum
/** listOrder has no documented date filter, so pages are read newest first up to this cap. */
const MAX_ORDER_PAGES = 10;

const STATUS_MAP: Record<string, PackageStatus> = {
  UNFULFILLED: "Created",
  CREATED: "Created",
  READY_FOR_SHIPMENT: "Picking",
  PARTIALLY_READY_FOR_SHIPMENT: "Picking",
  READY_FOR_PICK_UP: "Picking",
  PARTIALLY_FULFILLED: "Picking",
  FULFILLED: "Shipped",
  DELIVERED: "Delivered",
  PARTIALLY_DELIVERED: "Delivered",
  UNABLE_TO_DELIVER: "UnDelivered",
  CANCELLED: "Cancelled",
  PARTIALLY_CANCELLED: "Cancelled",
  REFUNDED: "Returned",
  PARTIALLY_REFUNDED: "Returned",
  REFUND_REQUEST_ACCEPTED: "Returned",
};

export const mapIkasStatus = (packageStatus: string, status: string): PackageStatus =>
  STATUS_MAP[packageStatus] ?? STATUS_MAP[status] ?? "Created";

/** `storeDomain` may be given as "magaza", "magaza.myikas.com" or a full URL. */
export function ikasStoreName(storeDomain: string): string {
  const name = storeDomain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/\.myikas\.com$/, "");
  if (!IKAS_STORE_NAME.test(name)) throw new Error("ikas mağaza adı geçersiz (ör. magazam ya da magazam.myikas.com).");
  return name;
}

const PRODUCTS_QUERY = `query Products($pagination: PaginationInput) {
  listProduct(pagination: $pagination) {
    hasNext
    data { id name variants { id sku barcodeList isActive prices { sellPrice discountPrice priceListId } stocks { stockCount stockLocationId } } }
  }
}`;

const ORDERS_QUERY = `query Orders($pagination: PaginationInput) {
  listOrder(pagination: $pagination) {
    hasNext
    data {
      id orderNumber orderedAt currencyCode totalFinalPrice totalPrice status orderPackageStatus
      customer { firstName lastName }
      orderLineItems { id quantity price finalPrice variant { id sku barcodeList name } }
    }
  }
}`;

const STOCK_LOCATIONS_QUERY = `query { listStockLocation { id name } }`;

const SAVE_STOCK = `mutation SaveStock($input: SaveStockLocationsInput!) { saveProductStockLocations(input: $input) }`;
const SAVE_PRICES = `mutation SavePrices($input: SaveVariantPricesInput!) { saveVariantPrices(input: $input) }`;

/** Our product externalId for an ikas variant: "<productId>:<variantId>". */
const variantKey = (productId: string, variantId: string) => `${productId}:${variantId}`;

export function createIkasAdapter(config: AdapterConfig, deps: AdapterDeps = {}): MarketplaceAdapter {
  const { storeDomain, apiClientId, apiClientSecret } = requireFields("ikas", config, [
    "storeDomain",
    "apiClientId",
    "apiClientSecret",
  ]);
  const store = ikasStoreName(storeDomain);
  const priceListId = str(config.priceListId).trim() || undefined;
  let stockLocationId = str(config.stockLocationId).trim() || undefined;
  const now = deps.now ?? Date.now;
  const oauth = createHttpClient({ baseUrl: `https://${store}.myikas.com/api/admin/oauth/`, maxRetries: 0, ...deps });
  let token: { value: string; expiresAt: number } | undefined;

  async function accessToken(): Promise<string> {
    if (token && token.expiresAt > now() + 60_000) return token.value;
    const form = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: apiClientId,
      client_secret: apiClientSecret,
    });
    const res = asRecord(
      await oauth.post("token", {
        rawBody: form.toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      }),
    );
    const value = str(res.access_token);
    if (!value) throw new Error("ikas erişim belirteci alınamadı.");
    token = { value, expiresAt: now() + num(res.expires_in, 14_400) * 1000 };
    return value;
  }

  const api = createHttpClient({
    baseUrl: IKAS_GRAPHQL_URL,
    authorization: async () => `Bearer ${await accessToken()}`,
    ...deps,
  });

  // GraphQL answers 200 with `errors` on failure; a write must never pass as applied.
  async function gql(query: string, variables: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const res = asRecord(await api.post("graphql", { body: { query, variables } }));
    const errors = asArray(res.errors).map(asRecord);
    if (errors.length > 0) throw new Error(`ikas isteği reddetti: ${str(errors[0].message) || "bilinmeyen hata"}`);
    return asRecord(res.data);
  }

  async function fetchProducts(query: PageRequest = {}): Promise<Page<MarketplaceProduct>> {
    const page = Math.max(1, Number(query.cursor ?? 1) || 1);
    const limit = clamp(query.pageSize, 1, PAGE_MAX, PAGE_MAX);
    const res = asRecord((await gql(PRODUCTS_QUERY, { pagination: { page, limit } })).listProduct);
    const items: MarketplaceProduct[] = [];
    for (const p of asArray(res.data).map(asRecord)) {
      for (const v of asArray(p.variants).map(asRecord)) {
        const prices = asArray(v.prices).map(asRecord);
        const price = prices.find((x) => (str(x.priceListId) || undefined) === priceListId) ?? prices[0] ?? {};
        const sell = num(price.sellPrice);
        const discount =
          price.discountPrice === null || price.discountPrice === undefined ? undefined : num(price.discountPrice);
        const stocks = asArray(v.stocks).map(asRecord);
        const stock = stockLocationId
          ? num(stocks.find((s) => str(s.stockLocationId) === stockLocationId)?.stockCount)
          : stocks.reduce((sum, s) => sum + num(s.stockCount), 0);
        items.push({
          externalId: variantKey(str(p.id), str(v.id)),
          barcode: str(asArray(v.barcodeList)[0]),
          merchantSku: str(v.sku),
          title: str(p.name),
          // ikas keeps the sale price as discountPrice and the strike-through price as sellPrice.
          price: discount !== undefined && discount > 0 ? discount : sell,
          listPrice: discount !== undefined && discount > 0 ? sell : undefined,
          stock,
        });
      }
    }
    return { items, nextCursor: res.hasNext === true ? String(page + 1) : undefined };
  }

  async function fetchOrders(query: OrdersQuery = {}): Promise<Page<MarketplaceOrder>> {
    const limit = clamp(query.pageSize, 1, PAGE_MAX, 50);
    const items: MarketplaceOrder[] = [];
    for (let page = 1; page <= MAX_ORDER_PAGES; page++) {
      const res = asRecord((await gql(ORDERS_QUERY, { pagination: { page, limit } })).listOrder);
      items.push(...asArray(res.data).map(asRecord).map(toOrder));
      if (res.hasNext !== true) break;
    }
    const filtered = items.filter(
      (o) =>
        (query.from === undefined || o.createdAt >= query.from) &&
        (query.to === undefined || o.createdAt <= query.to) &&
        (!query.status || o.status === query.status),
    );
    return { items: filtered };
  }

  async function locationId(): Promise<string> {
    if (stockLocationId) return stockLocationId;
    const list = asArray((await gql(STOCK_LOCATIONS_QUERY)).listStockLocation).map(asRecord);
    const first = str(list[0]?.id);
    if (!first) throw new Error("ikas mağazasında stok lokasyonu bulunamadı.");
    stockLocationId = first;
    return first;
  }

  async function updateStockPrice(updates: StockPriceUpdate[], options: WriteOptions = {}): Promise<WriteResult> {
    // Dry runs never touch ikas, so the id check only runs for real writes.
    if (options.dryRun === true) return { dryRun: true, applied: false };
    const rows = updates.map((u) => {
      const [productId, variantId] = (u.externalId ?? "").split(":");
      if (!productId || !variantId) throw new Error(`ikas güncellemesi için ürün kimliği eksik (barkod ${u.barcode}).`);
      return { u, productId, variantId };
    });
    const stock = rows.filter((r) => r.u.stock !== undefined);
    const price = rows.filter((r) => r.u.price !== undefined);
    if (stock.length === 0 && price.length === 0) return { dryRun: false, applied: false };
    if (stock.length > 0) {
      const location = await locationId();
      const ok = (
        await gql(SAVE_STOCK, {
          input: {
            productStockLocationInputs: stock.map((r) => ({
              productId: r.productId,
              variantId: r.variantId,
              stockLocationId: location,
              stockCount: Math.max(0, Math.floor(r.u.stock!)),
            })),
          },
        })
      ).saveProductStockLocations;
      if (ok !== true) throw new Error("ikas stok güncellemesini kabul etmedi.");
    }
    if (price.length > 0) {
      const ok = (
        await gql(SAVE_PRICES, {
          input: {
            ...(priceListId ? { priceListId } : {}),
            variantPriceInputs: price.map((r) => {
              const list = r.u.listPrice !== undefined && r.u.listPrice > r.u.price! ? money(r.u.listPrice) : undefined;
              return {
                productId: r.productId,
                variantId: r.variantId,
                price: list ? { sellPrice: list, discountPrice: money(r.u.price!) } : { sellPrice: money(r.u.price!) },
              };
            }),
          },
        })
      ).saveVariantPrices;
      if (ok !== true) throw new Error("ikas fiyat güncellemesini kabul etmedi.");
    }
    return { dryRun: false, applied: true };
  }

  return {
    code: "ikas",
    capabilities: new Set(IKAS_CAPABILITIES),
    fetchProducts,
    fetchOrders,
    updateStockPrice,
    ...unsupported("ikas", [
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
  const customer = asRecord(o.customer);
  const lines = asArray(o.orderLineItems)
    .map(asRecord)
    .map((l) => {
      const v = asRecord(l.variant);
      return {
        lineId: str(l.id),
        barcode: str(asArray(v.barcodeList)[0]),
        merchantSku: str(v.sku),
        productName: str(v.name),
        quantity: num(l.quantity, 1),
        price: num(l.finalPrice, num(l.price)),
      };
    });
  return {
    externalId: str(o.id),
    orderNumber: str(o.orderNumber) || str(o.id),
    status: mapIkasStatus(str(o.orderPackageStatus), str(o.status)),
    currencyCode: str(o.currencyCode) || "TRY",
    totalPrice: num(o.totalFinalPrice),
    grossAmount: num(o.totalPrice, num(o.totalFinalPrice)),
    customerFirstName: str(customer.firstName) || undefined,
    customerLastName: str(customer.lastName) || undefined,
    createdAt: num(o.orderedAt, 0),
    lines,
  };
}
