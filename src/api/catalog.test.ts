import { afterEach, describe, expect, it, vi } from "vitest";
import {
  describeStockPush,
  describeSync,
  listOrders,
  listProducts,
  setProductStock,
  syncAll,
  toProductItem,
  toShipmentPackage,
  type ApiOrder,
  type ApiProduct,
} from "./catalog";

afterEach(() => vi.unstubAllGlobals());

const apiProduct: ApiProduct = {
  id: "p1",
  name: "Kupa",
  barcode: "869",
  sku: null,
  category: null,
  brand: null,
  imageUrl: null,
  totalStock: 8,
  reservedStock: 1,
  buyingPrice: null,
  basePrice: 100,
  vatRate: null,
  channels: {
    trendyol: { active: true, price: 120, listPrice: 150, stock: 8, commissionRate: null, lastSyncAt: null },
  },
};

const apiOrder: ApiOrder = {
  id: "o1",
  externalId: 1001,
  marketplace: "n11",
  orderNumber: "ORD-1",
  packageStatus: "Created",
  customerFirstName: "Ayşe",
  customerLastName: "Yılmaz",
  grossAmount: 120,
  totalPrice: 100,
  cargoProviderName: null,
  cargoTrackingNumber: null,
  orderDate: 1_700_000_000_000,
  lines: [
    { id: "l1", productName: "Kupa", barcode: "869", merchantSku: null, quantity: 2, price: 50, currencyCode: "TRY" },
  ],
};

describe("catalog mapping", () => {
  it("maps a server product to the screen type, with unlisted channels marked", () => {
    const item = toProductItem(apiProduct);
    expect(item).toMatchObject({ id: "p1", sku: "869", vatRate: 20, buyingPrice: 0, totalStock: 8 });
    expect(item.channels.trendyol).toMatchObject({ active: true, price: 120, stock: 8, lastSync: "Henüz eşitlenmedi" });
    expect(item.channels.n11).toMatchObject({ active: false, stock: 0, lastSync: "Listelenmiyor" });
    const synced = toProductItem({
      ...apiProduct,
      channels: { n11: { ...apiProduct.channels.trendyol!, lastSyncAt: 1_700_000_000_000 } },
    });
    expect(synced.channels.n11.lastSync).not.toBe("Henüz eşitlenmedi");
  });

  it("maps a server order to a shipment package", () => {
    const pkg = toShipmentPackage(apiOrder);
    expect(pkg).toMatchObject({
      id: 1001,
      marketplace: "n11",
      packageStatus: "Created",
      totalPrice: 100,
      totalDiscount: 20,
      shipmentAddress: { fullName: "Ayşe Yılmaz" },
    });
    expect(pkg.lines[0]).toMatchObject({ lineId: 1, merchantSku: "", quantity: 2 });
    // ADR 0022: an order keeps its own platform code; it is never shown as another platform's.
    expect(toShipmentPackage({ ...apiOrder, marketplace: "idefix" }).marketplace).toBe("idefix");
    expect(
      toShipmentPackage({ ...apiOrder, marketplace: "other", totalPrice: null, grossAmount: null }).marketplace,
    ).toBe("other");
  });

  it("describes sync runs and stock pushes in Turkish", () => {
    expect(describeSync([])).toMatch(/Bağlı pazaryeri hesabı yok/);
    const text = describeSync([
      {
        accountId: "a",
        marketplace: "trendyol",
        products: { fetched: 3, created: 3, linked: 3 },
        orders: { fetched: 2, created: 1, statusChanged: 0, baseline: false },
        stockPush: [{ accountId: "a", marketplace: "n11", outcome: "PENDING", updates: 1 }],
      },
      { accountId: "b", marketplace: "n11", error: "Pazaryeri kimlik bilgilerini reddetti (401)." },
    ]);
    expect(text).toContain("Trendyol: 3 ürün, 1 yeni sipariş, 1 stok güncellemesi onay bekliyor");
    expect(text).toContain("N11: Pazaryeri kimlik bilgilerini reddetti (401).");
    expect(describeStockPush([])).toMatch(/listelenmiyor/);
    expect(
      describeStockPush([
        { accountId: "a", marketplace: "trendyol", outcome: "PENDING", updates: 1 },
        { accountId: "b", marketplace: "n11", outcome: "FAILED", updates: 1, error: "red" },
      ]),
    ).toBe("Stok kaydedildi. 1 kanal için güncelleme Onay Kuyruğu'nda bekliyor. Başarısız: n11 (red).");
  });
});

describe("catalog API calls", () => {
  it("calls the documented endpoints", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init: RequestInit = {}) => {
        calls.push(`${init.method ?? "GET"} ${url} ${init.body ?? ""}`.trim());
        const body = url.startsWith("/api/products/")
          ? { success: true, results: [] }
          : url === "/api/products"
            ? { success: true, products: [apiProduct] }
            : url === "/api/orders"
              ? { success: true, orders: [apiOrder] }
              : { success: true, summaries: [] };
        return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
      }),
    );
    expect(await listProducts()).toHaveLength(1);
    expect(await listOrders()).toHaveLength(1);
    expect(await setProductStock("p1", 5)).toEqual([]);
    expect(await syncAll()).toEqual([]);
    expect(calls).toEqual([
      "GET /api/products",
      "GET /api/orders",
      'PUT /api/products/p1/stock {"stock":5}',
      "POST /api/sync {}",
    ]);
  });
});
