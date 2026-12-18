import { describe, expect, it } from "vitest";
import { createMarketplaceRegistry } from "./adapters";
import { AdapterConfigError } from "./common";
import { runAdapterContractTests } from "./contract";
import { describeMarketplaceError } from "./describeError";
import { createHepsiburadaAdapter, HB_LISTING_SIT_URL, mapHepsiburadaStatus } from "./hepsiburada/adapter";
import { MarketplaceHttpError, MarketplaceTimeoutError } from "./http";
import { createN11Adapter, mapN11Status, N11TaskRejectedError } from "./n11/adapter";
import {
  createFakeMarketplaces,
  FAKE_CREDENTIALS,
  fakeClock,
  order,
  product,
  type FakeMarketplaces,
} from "./testing/fakeMarketplaces";
import { createTrendyolAdapter, mapTrendyolStatus, TRENDYOL_STAGE_URL } from "./trendyol/adapter";
import { AdapterNotRegisteredError, NotSupportedError } from "./types";

const seeded = () =>
  createFakeMarketplaces({
    trendyol: { products: [product(1), product(2), product(3)], orders: [order(1), order(2, { status: "Picking" })] },
    n11: { products: [product(1), product(2), product(3)], orders: [order(1), order(2, { status: "Shipped" })] },
    hepsiburada: {
      products: [product(1), product(2), product(3)],
      orders: [order(1, { status: "Open" }), order(2, { status: "Delivered" })],
    },
  });

const deps = (fake: FakeMarketplaces) => ({ fetch: fake.fetch, ...fakeClock() });
const trendyol = (fake = seeded()) => createTrendyolAdapter({ ...FAKE_CREDENTIALS.trendyol }, deps(fake));
const n11 = (fake = seeded()) => createN11Adapter({ ...FAKE_CREDENTIALS.n11 }, deps(fake));
const hepsiburada = (fake = seeded()) => createHepsiburadaAdapter({ ...FAKE_CREDENTIALS.hepsiburada }, deps(fake));

runAdapterContractTests("trendyol", () => trendyol());
runAdapterContractTests("n11", () => n11());
runAdapterContractTests("hepsiburada", () => hepsiburada());

describe("trendyol adapter", () => {
  it("sends the documented User-Agent and Basic auth to the production gateway", async () => {
    const fake = seeded();
    await trendyol(fake).fetchProducts({ pageSize: 2 });
    const [req] = fake.requests;
    expect(req.url.origin + req.url.pathname).toBe(
      `https://apigw.trendyol.com/integration/product/sellers/${FAKE_CREDENTIALS.trendyol.supplierId}/products/approved`,
    );
    expect(req.url.searchParams.get("size")).toBe("2");
    expect(req.headers["User-Agent"]).toBe(`${FAKE_CREDENTIALS.trendyol.supplierId} - SelfIntegration`);
    expect(req.headers.Authorization).toMatch(/^Basic /);
  });

  it("uses the stage gateway in test mode", async () => {
    const fake = seeded();
    const a = createTrendyolAdapter({ ...FAKE_CREDENTIALS.trendyol, testMode: true }, deps(fake));
    await a.fetchProducts();
    expect(fake.requests[0].url.href.startsWith(TRENDYOL_STAGE_URL)).toBe(true);
  });

  it("maps variants to products and caps page size at 100", async () => {
    const fake = seeded();
    const page = await trendyol(fake).fetchProducts({ pageSize: 500 });
    expect(fake.requests[0].url.searchParams.get("size")).toBe("100");
    expect(page.nextCursor).toBeUndefined();
    expect(page.items[0]).toEqual({
      externalId: "p1",
      barcode: "8690000000001",
      merchantSku: "SKU-1",
      title: "Ürün 1",
      price: 101,
      listPrice: 121,
      stock: 10,
    });
  });

  it("reads v2 shipment packages with status and date filters", async () => {
    const fake = seeded();
    const a = trendyol(fake);
    const all = await a.fetchOrders();
    expect(all.items.map((o) => o.orderNumber)).toEqual(["ORD-1", "ORD-2"]);
    expect(all.items[0]).toMatchObject({
      externalId: "1001",
      status: "Created",
      totalPrice: 101,
      customerFirstName: "Ayşe",
      customerLastName: "Yılmaz",
      lines: [{ barcode: "8690000000001", merchantSku: "SKU-1", quantity: 1, price: 101 }],
    });
    const req = fake.requests[0];
    expect(req.url.pathname).toContain("/v2/orders");
    expect(req.url.searchParams.get("orderByField")).toBe("PackageLastModifiedDate");
    const picking = await a.fetchOrders({ status: "Picking", from: 0, to: Date.now() });
    expect(picking.items.map((o) => o.orderNumber)).toEqual(["ORD-2"]);
    expect(fake.requests[1].url.searchParams.get("startDate")).toBe("0");
  });

  it("posts price and inventory in batches of 1000 and returns batch ids", async () => {
    const fake = seeded();
    const updates = Array.from({ length: 1001 }, (_, i) => ({ barcode: `b${i}`, stock: 1 }));
    const res = await trendyol(fake).updateStockPrice(updates);
    expect(res.applied).toBe(true);
    expect(res.references).toHaveLength(2);
    const writes = fake.writes("trendyol");
    expect(writes.map((w) => (w.body as { items: unknown[] }).items.length)).toEqual([1000, 1]);
  });

  it("sends salePrice with a listPrice that is never below it", async () => {
    const fake = seeded();
    const a = trendyol(fake);
    await a.updateStockPrice([{ barcode: "8690000000001", stock: 4, price: 99.999, listPrice: 50 }]);
    expect(fake.writes("trendyol")[0].body).toEqual({
      items: [{ barcode: "8690000000001", quantity: 4, salePrice: 100, listPrice: 100 }],
    });
    expect((await a.fetchProducts()).items[0]).toMatchObject({ stock: 4, price: 100 });
  });

  it("refuses updates without a barcode and does nothing for an empty list", async () => {
    const a = trendyol();
    await expect(a.updateStockPrice([{ barcode: "", stock: 1 }])).rejects.toThrow(/barkod/);
    expect(await a.updateStockPrice([])).toEqual({ dryRun: false, applied: false });
  });

  it("surfaces authentication errors as MarketplaceHttpError 401", async () => {
    const fake = seeded();
    const a = createTrendyolAdapter({ ...FAKE_CREDENTIALS.trendyol, apiSecret: "wrong" }, deps(fake));
    const err = await a.fetchProducts().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MarketplaceHttpError);
    expect((err as MarketplaceHttpError).status).toBe(401);
  });

  it("maps every documented package status", () => {
    expect(mapTrendyolStatus("Awaiting")).toBe("Created");
    expect(mapTrendyolStatus("UnPacked")).toBe("Picking");
    expect(mapTrendyolStatus("AtCollectionPoint")).toBe("Shipped");
    expect(mapTrendyolStatus("UnSupplied")).toBe("Cancelled");
    expect(mapTrendyolStatus("Returned")).toBe("Returned");
    expect(mapTrendyolStatus("SomethingNew")).toBe("Created");
  });

  it("requires supplierId, apiKey and apiSecret", () => {
    expect(() => createTrendyolAdapter({ supplierId: "1" })).toThrow(AdapterConfigError);
  });

  it("does not support order status writes or questions yet", async () => {
    await expect(trendyol().fetchQuestions()).rejects.toBeInstanceOf(NotSupportedError);
  });
});

describe("n11 adapter", () => {
  it("authenticates with appkey/appsecret headers", async () => {
    const fake = seeded();
    await n11(fake).fetchProducts();
    const [req] = fake.requests;
    expect(req.url.href).toContain("https://api.n11.com/ms/product-query");
    expect(req.headers.appkey).toBe(FAKE_CREDENTIALS.n11.appKey);
    expect(req.headers.appsecret).toBe(FAKE_CREDENTIALS.n11.appSecret);
    expect(req.headers.Authorization).toBeUndefined();
  });

  it("maps product-query content and caps size at 250", async () => {
    const fake = seeded();
    const page = await n11(fake).fetchProducts({ pageSize: 1000 });
    expect(fake.requests[0].url.searchParams.get("size")).toBe("250");
    expect(page.items[1]).toEqual({
      externalId: "2",
      barcode: "8690000000002",
      merchantSku: "SKU-2",
      title: "Ürün 2",
      price: 102,
      listPrice: 122,
      stock: 20,
    });
  });

  it("reads shipment packages and maps customer and dates", async () => {
    const fake = seeded();
    const a = n11(fake);
    const { items } = await a.fetchOrders();
    expect(items[0]).toMatchObject({
      externalId: "1001",
      orderNumber: "ORD-1",
      status: "Created",
      currencyCode: "TRY",
      customerFirstName: "Ayşe",
      customerLastName: "Yılmaz",
      createdAt: order(1).createdAt,
    });
    expect((await a.fetchOrders({ status: "Shipped" })).items.map((o) => o.orderNumber)).toEqual(["ORD-2"]);
  });

  it("returns nothing for statuses n11 cannot filter, without calling the API", async () => {
    const fake = seeded();
    expect(await n11(fake).fetchOrders({ status: "Invoiced" })).toEqual({ items: [] });
    expect(fake.requests).toHaveLength(0);
  });

  it("queues a price/stock task keyed by stock code", async () => {
    const fake = seeded();
    const a = n11(fake);
    const res = await a.updateStockPrice([{ barcode: "8690000000001", merchantSku: "SKU-1", stock: 3, price: 80 }]);
    expect(res).toMatchObject({ dryRun: false, applied: true });
    expect(fake.writes("n11")[0].body).toEqual({
      payload: {
        integrator: "PazarEntegra360",
        skus: [{ stockCode: "SKU-1", quantity: 3, salePrice: 80, listPrice: 80, currencyType: "TL" }],
      },
    });
    expect((await a.fetchProducts()).items[0]).toMatchObject({ stock: 3, price: 80 });
  });

  it("throws when n11 rejects the task and when the stock code is missing", async () => {
    const fake = seeded();
    fake.n11RejectReasons = ["listPrice salePrice'tan küçük olamaz"];
    const a = n11(fake);
    await expect(a.updateStockPrice([{ barcode: "b", merchantSku: "SKU-1", price: 1 }])).rejects.toBeInstanceOf(
      N11TaskRejectedError,
    );
    await expect(a.updateStockPrice([{ barcode: "b", stock: 1 }])).rejects.toThrow(/stok kodu/);
  });

  it("maps n11 package statuses", () => {
    expect(mapN11Status("Unpacked")).toBe("Picking");
    expect(mapN11Status("UnSupplied")).toBe("Cancelled");
    expect(mapN11Status("Delivered")).toBe("Delivered");
  });
});

describe("hepsiburada adapter", () => {
  it("lists with offset/limit on the listing host using Basic merchantId:serviceKey", async () => {
    const fake = seeded();
    const a = hepsiburada(fake);
    const first = await a.fetchProducts({ pageSize: 2 });
    expect(first.items.map((p) => p.merchantSku)).toEqual(["SKU-1", "SKU-2"]);
    expect(first.nextCursor).toBe("2");
    const second = await a.fetchProducts({ pageSize: 2, cursor: first.nextCursor });
    expect(second.items.map((p) => p.merchantSku)).toEqual(["SKU-3"]);
    expect(second.nextCursor).toBeUndefined();
    const req = fake.requests[0];
    expect(req.url.href).toContain(
      `listing-external.hepsiburada.com/listings/merchantid/${FAKE_CREDENTIALS.hepsiburada.merchantId}`,
    );
    expect(req.headers["User-Agent"]).toBe("PazarEntegra360");
  });

  it("uses the SIT hosts and the integrator name when configured", async () => {
    const fake = seeded();
    const a = createHepsiburadaAdapter(
      { ...FAKE_CREDENTIALS.hepsiburada, testMode: true, integratorName: "magazam_dev" },
      deps(fake),
    );
    await a.fetchProducts();
    expect(fake.requests[0].url.href.startsWith(HB_LISTING_SIT_URL)).toBe(true);
    expect(fake.requests[0].headers["User-Agent"]).toBe("magazam_dev");
  });

  it("groups OMS line items into orders and filters client side", async () => {
    const fake = seeded();
    const a = hepsiburada(fake);
    const { items } = await a.fetchOrders();
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      externalId: "ORD-1",
      status: "Created",
      totalPrice: 101,
      currencyCode: "TRY",
      lines: [{ merchantSku: "SKU-1", quantity: 1, price: 101 }],
    });
    expect((await a.fetchOrders({ status: "Delivered" })).items.map((o) => o.orderNumber)).toEqual(["ORD-2"]);
    expect((await a.fetchOrders({ from: order(2).createdAt })).items.map((o) => o.orderNumber)).toEqual(["ORD-2"]);
    expect((await a.fetchOrders({ to: order(1).createdAt })).items.map((o) => o.orderNumber)).toEqual(["ORD-1"]);
  });

  it("keeps an order whole when its lines fall across OMS pages", async () => {
    const fake = seeded();
    fake.hepsiburada.orders = [
      order(1, {
        lines: [
          { barcode: "", sku: "SKU-1", name: "Ürün 1", quantity: 1, price: 101 },
          { barcode: "", sku: "SKU-2", name: "Ürün 2", quantity: 2, price: 50 },
          { barcode: "", sku: "SKU-3", name: "Ürün 3", quantity: 1, price: 10 },
        ],
      }),
    ];
    const page = await hepsiburada(fake).fetchOrders({ pageSize: 2 });
    expect(page.nextCursor).toBeUndefined();
    expect(page.items).toHaveLength(1);
    expect(page.items[0].lines.map((l) => l.merchantSku)).toEqual(["SKU-1", "SKU-2", "SKU-3"]);
    expect(page.items[0].totalPrice).toBe(211);
    expect(fake.requests.filter((r) => r.url.pathname.includes("/orders/")).length).toBe(2);
  });

  it("uploads stock and price separately and returns both upload ids", async () => {
    const fake = seeded();
    const a = hepsiburada(fake);
    const res = await a.updateStockPrice([
      { barcode: "", merchantSku: "SKU-2", externalId: "p2", stock: 7, price: 55.5 },
    ]);
    expect(res.references).toEqual([expect.stringMatching(/^stock:/), expect.stringMatching(/^price:/)]);
    const writes = fake.writes("hepsiburada");
    expect(writes.map((w) => w.url.pathname.split("/").pop())).toEqual(["stock-uploads", "price-uploads"]);
    expect(writes[0].body).toEqual([{ hepsiburadaSku: "p2", merchantSku: "SKU-2", availableStock: 7 }]);
    expect((await a.fetchProducts()).items[1]).toMatchObject({ stock: 7, price: 55.5 });
    expect(await a.updateStockPrice([])).toEqual({ dryRun: false, applied: false });
    await expect(a.updateStockPrice([{ barcode: "x", stock: 1 }])).rejects.toThrow(/stok kodu/);
  });

  it("maps Hepsiburada statuses", () => {
    expect(mapHepsiburadaStatus("Packaged")).toBe("Picking");
    expect(mapHepsiburadaStatus("CancelledByCustomer")).toBe("Cancelled");
    expect(mapHepsiburadaStatus("InTransit")).toBe("Shipped");
    expect(mapHepsiburadaStatus("Unknown")).toBe("Created");
  });
});

describe("marketplace registry and errors", () => {
  it("creates all three adapters from stored account config", async () => {
    const fake = seeded();
    const registry = createMarketplaceRegistry(deps(fake));
    expect(registry.create("trendyol", { config: { ...FAKE_CREDENTIALS.trendyol } }).code).toBe("trendyol");
    expect(registry.create("n11", { config: { ...FAKE_CREDENTIALS.n11 } }).code).toBe("n11");
    expect(registry.create("hepsiburada", { config: { ...FAKE_CREDENTIALS.hepsiburada } }).code).toBe("hepsiburada");
    expect(() => registry.create("ikas", { config: {} })).toThrow(AdapterNotRegisteredError);
  });

  it("explains failures in Turkish without leaking credentials", () => {
    const cases: [unknown, RegExp][] = [
      [new MarketplaceHttpError(401, "GET", "/x", ""), /kimlik/i],
      [new MarketplaceHttpError(403, "GET", "/x", ""), /yetki|izin|erişim/i],
      [new MarketplaceHttpError(404, "GET", "/x", ""), /bulunamadı/i],
      [new MarketplaceHttpError(429, "GET", "/x", ""), /sınır/i],
      [new MarketplaceHttpError(503, "GET", "/x", ""), /pazaryeri|sunucu|geçici/i],
      [new MarketplaceTimeoutError("GET", "/x", 10), /zaman|yanıt/i],
      [new AdapterConfigError("n11", ["appKey"]), /appKey/],
      [new NotSupportedError("n11", "fetchClaims"), /desteklemiyor/i],
      [new TypeError("fetch failed"), /bağlan|ağ/i],
    ];
    for (const [err, re] of cases) expect(describeMarketplaceError(err)).toMatch(re);
    expect(describeMarketplaceError("odd")).toBeTruthy();
  });
});
