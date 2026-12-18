// In-memory stand-ins for the Trendyol, n11 and Hepsiburada seller APIs, used only by tests.
// They answer the request shapes documented in docs/pazaryerleri/*.md so adapters, the sync
// service and routes can be exercised end to end without any network access (ADR 0014).

import { HB_LISTING_SIT_URL, HB_LISTING_URL, HB_OMS_SIT_URL, HB_OMS_URL } from "../hepsiburada/adapter";
import { N11_BASE_URL } from "../n11/adapter";
import { TRENDYOL_PROD_URL, TRENDYOL_STAGE_URL } from "../trendyol/adapter";

export interface FakeProduct {
  id: string;
  barcode: string;
  sku: string;
  title: string;
  price: number;
  listPrice?: number;
  stock: number;
}

export interface FakeOrderLine {
  barcode: string;
  sku: string;
  name: string;
  quantity: number;
  price: number;
}

export interface FakeOrder {
  id: string;
  number: string;
  /** Marketplace's own status string (e.g. Trendyol "Created", Hepsiburada "Open"). */
  status: string;
  total: number;
  createdAt: number;
  customer: string;
  lines: FakeOrderLine[];
}

export interface FakeStore {
  products: FakeProduct[];
  orders: FakeOrder[];
}

export interface RecordedRequest {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: unknown;
}

/** Credentials the fakes accept; any other value gets a 401. */
export const FAKE_CREDENTIALS = {
  trendyol: { supplierId: "111111", apiKey: ["tk", "test"].join("-"), apiSecret: ["ts", "test"].join("-") },
  n11: { appKey: ["nk", "test"].join("-"), appSecret: ["ns", "test"].join("-") },
  hepsiburada: { merchantId: "hb-merchant-1", serviceKey: ["hk", "test"].join("-") },
} as const;

const basic = (user: string, password: string) => `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const intParam = (url: URL, name: string, fallback: number) => {
  const v = url.searchParams.get(name);
  return v === null ? fallback : Number(v);
};

function inRange(url: URL, at: number, from = "startDate", to = "endDate") {
  const start = url.searchParams.get(from);
  const end = url.searchParams.get(to);
  return (start === null || at >= Number(start)) && (end === null || at <= Number(end));
}

export function product(i: number, overrides: Partial<FakeProduct> = {}): FakeProduct {
  return {
    id: `p${i}`,
    barcode: `869000000000${i}`,
    sku: `SKU-${i}`,
    title: `Ürün ${i}`,
    price: 100 + i,
    listPrice: 120 + i,
    stock: 10 * i,
    ...overrides,
  };
}

export function order(i: number, overrides: Partial<FakeOrder> = {}): FakeOrder {
  return {
    id: `${1000 + i}`,
    number: `ORD-${i}`,
    status: "Created",
    total: 101,
    createdAt: Date.UTC(2026, 11, 10, 12, i),
    customer: "Ayşe Yılmaz",
    lines: [{ barcode: "8690000000001", sku: "SKU-1", name: "Ürün 1", quantity: 1, price: 101 }],
    ...overrides,
  };
}

/** Fake clock for adapter tests: `sleep` advances `now` instantly, so rate limits cost no real time. */
export function fakeClock(start = Date.UTC(2026, 11, 18)) {
  let t = start;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
  };
}

export interface FakeMarketplaces {
  trendyol: FakeStore;
  n11: FakeStore;
  hepsiburada: FakeStore;
  requests: RecordedRequest[];
  /** Force a host ("trendyol" | "n11" | "hepsiburada") to answer every request with this status. */
  failures: Partial<Record<"trendyol" | "n11" | "hepsiburada", number>>;
  /** When set, n11 price/stock tasks come back as REJECT with these reasons. */
  n11RejectReasons?: string[];
  fetch: typeof fetch;
  writes: (host: "trendyol" | "n11" | "hepsiburada") => RecordedRequest[];
}

export function createFakeMarketplaces(
  seed: Partial<Record<"trendyol" | "n11" | "hepsiburada", Partial<FakeStore>>> = {},
): FakeMarketplaces {
  const store = (s?: Partial<FakeStore>): FakeStore => ({
    products: (s?.products ?? []).map((p) => ({ ...p })),
    orders: (s?.orders ?? []).map((o) => ({ ...o, lines: o.lines.map((l) => ({ ...l })) })),
  });
  const fake: FakeMarketplaces = {
    trendyol: store(seed.trendyol),
    n11: store(seed.n11),
    hepsiburada: store(seed.hepsiburada),
    requests: [],
    failures: {},
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const headers = { ...((init?.headers as Record<string, string> | undefined) ?? {}) };
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      fake.requests.push({ method, url, headers, body });
      if (marketplaceOf(url) === "trendyol") return trendyol(fake, url, method, headers, body);
      if (marketplaceOf(url) === "n11") return n11(fake, url, method, headers, body);
      if (marketplaceOf(url) === "hepsiburada") return hepsiburada(fake, url, method, headers, body);
      throw new Error(`Unexpected host in test: ${url.host}`);
    },
    writes: (host) => fake.requests.filter((r) => r.method !== "GET" && marketplaceOf(r.url) === host),
  };
  return fake;
}

/** Exact hosts the adapters call; matching by suffix would accept look-alike hosts. */
const HOSTS: Record<string, "trendyol" | "n11" | "hepsiburada"> = {
  [new URL(TRENDYOL_PROD_URL).host]: "trendyol",
  [new URL(TRENDYOL_STAGE_URL).host]: "trendyol",
  [new URL(N11_BASE_URL).host]: "n11",
  [new URL(HB_LISTING_URL).host]: "hepsiburada",
  [new URL(HB_LISTING_SIT_URL).host]: "hepsiburada",
  [new URL(HB_OMS_URL).host]: "hepsiburada",
  [new URL(HB_OMS_SIT_URL).host]: "hepsiburada",
};

function marketplaceOf(url: URL): "trendyol" | "n11" | "hepsiburada" | undefined {
  return Object.hasOwn(HOSTS, url.host) ? HOSTS[url.host] : undefined;
}

function trendyol(fake: FakeMarketplaces, url: URL, method: string, headers: Record<string, string>, body: unknown) {
  const c = FAKE_CREDENTIALS.trendyol;
  if (fake.failures.trendyol) return json(fake.failures.trendyol, { errors: [{ message: "fail" }] });
  if (headers["User-Agent"] !== `${c.supplierId} - SelfIntegration`) return json(403, { message: "user agent" });
  if (headers.Authorization !== basic(c.apiKey, c.apiSecret)) {
    return json(401, { exception: "ClientApiAuthenticationException" });
  }
  const s = fake.trendyol;
  const path = url.pathname;
  const base = `/integration/`;
  if (method === "GET" && path === `${base}product/sellers/${c.supplierId}/products/approved`) {
    const page = intParam(url, "page", 0);
    const size = intParam(url, "size", 20);
    const slice = s.products.slice(page * size, page * size + size);
    return json(200, {
      page,
      size,
      totalElements: s.products.length,
      totalPages: Math.ceil(s.products.length / size),
      content: slice.map((p) => ({
        contentId: Number(p.id.replace(/\D/g, "")) || 1,
        title: p.title,
        variants: [
          {
            variantId: p.id,
            barcode: p.barcode,
            stockCode: p.sku,
            price: { salePrice: p.price, listPrice: p.listPrice ?? p.price },
            stock: { quantity: p.stock },
          },
        ],
      })),
    });
  }
  if (method === "GET" && path === `${base}order/sellers/${c.supplierId}/v2/orders`) {
    const page = intParam(url, "page", 0);
    const size = intParam(url, "size", 50);
    const status = url.searchParams.get("status");
    const rows = s.orders.filter((o) => (!status || o.status === status) && inRange(url, o.createdAt));
    return json(200, {
      page,
      size,
      totalPages: Math.ceil(rows.length / size),
      content: rows.slice(page * size, page * size + size).map((o) => {
        const [first, ...rest] = o.customer.split(" ");
        return {
          shipmentPackageId: Number(o.id),
          orderNumber: o.number,
          shipmentPackageStatus: o.status,
          packageTotalPrice: o.total,
          packageGrossAmount: o.total,
          currencyCode: "TRY",
          orderDate: o.createdAt,
          customerFirstName: first,
          customerLastName: rest.join(" "),
          cargoProviderName: "Trendyol Express",
          cargoTrackingNumber: 7330000000000 + Number(o.id),
          lines: o.lines.map((l) => ({
            barcode: l.barcode,
            stockCode: l.sku,
            productName: l.name,
            quantity: l.quantity,
            lineUnitPrice: l.price,
          })),
        };
      }),
    });
  }
  if (method === "POST" && path === `${base}inventory/sellers/${c.supplierId}/products/price-and-inventory`) {
    const items = (body as { items: { barcode: string; quantity?: number; salePrice?: number }[] }).items;
    for (const it of items) {
      const p = s.products.find((x) => x.barcode === it.barcode);
      if (!p) continue;
      if (it.quantity !== undefined) p.stock = it.quantity;
      if (it.salePrice !== undefined) p.price = it.salePrice;
    }
    return json(200, { batchRequestId: `batch-${fake.requests.length}` });
  }
  return json(404, { message: `no route ${method} ${path}` });
}

function n11(fake: FakeMarketplaces, url: URL, method: string, headers: Record<string, string>, body: unknown) {
  const c = FAKE_CREDENTIALS.n11;
  if (fake.failures.n11) return json(fake.failures.n11, { message: "fail" });
  if (headers.appkey !== c.appKey || headers.appsecret !== c.appSecret) return json(401, { message: "unauthorized" });
  const s = fake.n11;
  if (method === "GET" && url.pathname === "/ms/product-query") {
    const page = intParam(url, "page", 0);
    const size = intParam(url, "size", 20);
    return json(200, {
      totalElements: s.products.length,
      totalPages: Math.ceil(s.products.length / size),
      content: s.products.slice(page * size, page * size + size).map((p) => ({
        n11ProductId: Number(p.id.replace(/\D/g, "")) || 1,
        stockCode: p.sku,
        barcode: p.barcode,
        title: p.title,
        salePrice: p.price,
        listPrice: p.listPrice ?? p.price,
        quantity: p.stock,
        currencyType: "TL",
      })),
    });
  }
  if (method === "GET" && url.pathname === "/rest/delivery/v1/shipmentPackages") {
    const page = intParam(url, "page", 0);
    const size = intParam(url, "size", 50);
    const status = url.searchParams.get("status");
    const rows = s.orders.filter((o) => (!status || o.status === status) && inRange(url, o.createdAt));
    return json(200, {
      totalPages: Math.ceil(rows.length / size),
      content: rows.slice(page * size, page * size + size).map((o) => ({
        id: Number(o.id),
        orderNumber: o.number,
        shipmentPackageStatus: o.status,
        totalAmount: o.total,
        lastModifiedDate: o.createdAt + 1000,
        customerfullName: o.customer,
        cargoProviderName: "Yurtiçi Kargo",
        packageHistories: [{ createdDate: o.createdAt, status: "Created" }],
        lines: o.lines.map((l) => ({
          productName: l.name,
          stockCode: l.sku,
          barcode: l.barcode,
          quantity: l.quantity,
          price: l.price,
        })),
      })),
    });
  }
  if (method === "POST" && url.pathname === "/ms/product/tasks/price-stock-update") {
    if (fake.n11RejectReasons)
      return json(200, { id: 9, type: "SKU_UPDATE", status: "REJECT", reasons: fake.n11RejectReasons });
    const skus = (body as { payload: { skus: { stockCode: string; quantity?: number; salePrice?: number }[] } }).payload
      .skus;
    for (const sku of skus) {
      const p = s.products.find((x) => x.sku === sku.stockCode);
      if (!p) continue;
      if (sku.quantity !== undefined) p.stock = sku.quantity;
      if (sku.salePrice !== undefined) p.price = sku.salePrice;
    }
    return json(200, { id: fake.requests.length, type: "SKU_UPDATE", status: "IN_QUEUE", reasons: [] });
  }
  return json(404, { message: `no route ${method} ${url.pathname}` });
}

function hepsiburada(fake: FakeMarketplaces, url: URL, method: string, headers: Record<string, string>, body: unknown) {
  const c = FAKE_CREDENTIALS.hepsiburada;
  if (fake.failures.hepsiburada) return json(fake.failures.hepsiburada, { message: "fail" });
  if (headers.Authorization !== basic(c.merchantId, c.serviceKey)) return json(401, { message: "unauthorized" });
  const s = fake.hepsiburada;
  const listingBase = `/listings/merchantid/${c.merchantId}`;
  if (url.host.startsWith("listing-external")) {
    if (method === "GET" && url.pathname === listingBase) {
      const offset = intParam(url, "offset", 0);
      const limit = intParam(url, "limit", 10);
      return json(200, {
        totalCount: s.products.length,
        listings: s.products.slice(offset, offset + limit).map((p) => ({
          hepsiburadaSku: p.id,
          merchantSku: p.sku,
          productName: p.title,
          price: p.price,
          availableStock: p.stock,
        })),
      });
    }
    if (
      method === "POST" &&
      (url.pathname === `${listingBase}/stock-uploads` || url.pathname === `${listingBase}/price-uploads`)
    ) {
      const isStock = url.pathname.endsWith("stock-uploads");
      for (const row of body as {
        merchantSku?: string;
        hepsiburadaSku?: string;
        availableStock?: number;
        price?: number;
      }[]) {
        const p = s.products.find((x) => x.sku === row.merchantSku || x.id === row.hepsiburadaSku);
        if (!p) continue;
        if (isStock && row.availableStock !== undefined) p.stock = row.availableStock;
        if (!isStock && row.price !== undefined) p.price = row.price;
      }
      return json(200, { id: `upload-${fake.requests.length}` });
    }
  }
  if (
    url.host.startsWith("oms-external") &&
    method === "GET" &&
    url.pathname === `/orders/merchantid/${c.merchantId}`
  ) {
    const offset = intParam(url, "offset", 0);
    const limit = intParam(url, "limit", 10);
    const rows = s.orders.flatMap((o) =>
      o.lines.map((l) => ({
        orderNumber: o.number,
        status: o.status,
        orderDate: new Date(o.createdAt).toISOString(),
        customerName: o.customer,
        merchantSku: l.sku,
        productName: l.name,
        quantity: l.quantity,
        unitPrice: { amount: l.price, currency: "TRY" },
        totalPrice: { amount: l.price * l.quantity, currency: "TRY" },
      })),
    );
    return json(200, { totalCount: rows.length, items: rows.slice(offset, offset + limit) });
  }
  return json(404, { message: `no route ${method} ${url.pathname}` });
}
