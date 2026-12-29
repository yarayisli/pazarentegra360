import { describe, expect, it } from "vitest";
import { createAmazonAdapter, mapAmazonStatus } from "./amazon/adapter";
import { runAdapterContractTests } from "./contract";
import { createIdefixAdapter, idefixDate, mapIdefixStatus } from "./idefix/adapter";
import { createIkasAdapter, ikasStoreName, mapIkasStatus } from "./ikas/adapter";
import { PLATFORMS, platformOf } from "./platforms";
import {
  createFakeMarketplaces,
  FAKE_CREDENTIALS,
  fakeClock,
  order,
  product,
  question,
  type FakeMarketplaces,
} from "./testing/fakeMarketplaces";
import { tokenCalls } from "./testing/fakePlatforms";
import { ADAPTER_METHODS } from "./types";

const DEC_9 = Date.UTC(2026, 11, 9);

const seeded = () =>
  createFakeMarketplaces({
    idefix: {
      products: [product(1), product(2)],
      orders: [
        order(1, { status: "created", lines: [{ ...line(1), quantity: 2, commissionRate: 15 }] }),
        order(2, { status: "shipment_in_cargo" }),
      ],
      claims: [
        {
          id: "241",
          orderNumber: "ORD-2",
          status: "waiting_vendor_approve",
          createdAt: Date.UTC(2026, 11, 15),
          reason: "Beğenmedim",
          items: [{ id: "262", barcode: product(1).barcode, sku: "SKU-1", name: "Ürün 1" }],
        },
      ],
      questions: [question(1), question(2, { answer: "Evet." })],
    },
    amazon: {
      products: [product(1), product(2), product(3)],
      orders: [order(1, { number: "405-1111111-1111111", status: "UNSHIPPED" }), order(2, { status: "SHIPPED" })],
    },
    ikas: {
      products: [product(1), product(2, { listPrice: 150 })],
      orders: [order(1, { status: "UNFULFILLED" }), order(2, { status: "FULFILLED" })],
    },
  });

function line(i: number) {
  const p = product(i);
  return { barcode: p.barcode, sku: p.sku, name: p.title, quantity: 1, price: p.price };
}

const deps = (fake: FakeMarketplaces) => ({ fetch: fake.fetch, ...fakeClock() });
const idefix = (fake = seeded()) => createIdefixAdapter({ ...FAKE_CREDENTIALS.idefix }, deps(fake));
const amazon = (fake = seeded()) => createAmazonAdapter({ ...FAKE_CREDENTIALS.amazon }, deps(fake));
const ikas = (fake = seeded()) => createIkasAdapter({ ...FAKE_CREDENTIALS.ikas }, deps(fake));

runAdapterContractTests("idefix", () => idefix());
runAdapterContractTests("amazon", () => amazon());
runAdapterContractTests("ikas", () => ikas());

describe("platform definitions", () => {
  it("lists each platform once and keeps its table in step with its adapter", () => {
    const fake = seeded();
    expect(new Set(PLATFORMS.map((p) => p.code)).size).toBe(PLATFORMS.length);
    for (const p of PLATFORMS) {
      expect(new Set(p.fields.map((f) => f.key)).size, p.code).toBe(p.fields.length);
      expect(
        p.fields.some((f) => f.required),
        p.code,
      ).toBe(true);
      expect(
        p.capabilities.every((m) => ADAPTER_METHODS.includes(m)),
        p.code,
      ).toBe(true);
      if (!p.createAdapter) continue;
      const config = { ...(FAKE_CREDENTIALS as Record<string, Record<string, string>>)[p.code] };
      const adapter = p.createAdapter(config, { fetch: fake.fetch });
      expect(adapter.code).toBe(p.code);
      expect([...adapter.capabilities].sort(), p.code).toEqual([...p.capabilities].sort());
      if (p.stockPriceWritable) expect(p.capabilities).toContain("updateStockPrice");
      if (p.answerLimits) expect(p.capabilities).toContain("answerQuestion");
      if (p.cargoProviders) expect(p.orderOperations).toContain("CARGO_PROVIDER");
      for (const op of p.orderOperations) {
        const method = {
          PICKING: "updateOrderStatus",
          INVOICED: "updateOrderStatus",
          CARGO_PROVIDER: "changeCargoProvider",
          INVOICE_LINK: "sendInvoiceLink",
          CANCEL_LINES: "cancelOrderLines",
        }[op];
        expect(p.capabilities, `${p.code} ${op}`).toContain(method);
      }
    }
  });

  it("finds platforms by code and nothing else", () => {
    expect(platformOf("idefix")?.name).toBe("idefix");
    expect(platformOf("__proto__")).toBeUndefined();
    expect(platformOf("ebay")).toBeUndefined();
  });
});

describe("idefix adapter", () => {
  it("sends the documented X-API-KEY to the production hosts", async () => {
    const fake = seeded();
    const page = await idefix(fake).fetchProducts({ pageSize: 1 });
    const [req] = fake.requests;
    expect(req.url.origin + req.url.pathname).toBe(
      `https://merchantapi.idefix.com/pim/pool/${FAKE_CREDENTIALS.idefix.vendorId}/list`,
    );
    const { apiKey, apiSecret } = FAKE_CREDENTIALS.idefix;
    expect(req.headers["X-API-KEY"]).toBe(Buffer.from(`${apiKey}:${apiSecret}`).toString("base64"));
    expect(page.items[0]).toMatchObject({ barcode: product(1).barcode, merchantSku: "SKU-1", stock: 10 });
    expect(page.nextCursor).toBe("2");
  });

  it("rejects wrong keys with the marketplace's 401", async () => {
    const fake = seeded();
    const a = createIdefixAdapter({ ...FAKE_CREDENTIALS.idefix, apiSecret: "wrong" }, deps(fake));
    await expect(a.fetchProducts()).rejects.toThrow(/401/);
  });

  it("formats dates in Istanbul time and maps shipments, lines and commission", async () => {
    expect(idefixDate(Date.UTC(2026, 11, 9, 21, 5, 7))).toBe("2026/12/10 00:05:07");
    const fake = seeded();
    const { items } = await idefix(fake).fetchOrders({ from: DEC_9 });
    expect(fake.requests[0].url.searchParams.get("startDate")).toBe("2026/12/09 03:00:00");
    const first = items.find((o) => o.orderNumber === "ORD-1")!;
    expect(first.status).toBe("Created");
    // One line per unit: two units arrive as two lines with their own ids.
    expect(first.lines).toHaveLength(2);
    expect(first.lines[0].commissionRate).toBe(15);
    expect(items.find((o) => o.orderNumber === "ORD-2")!.status).toBe("Shipped");
    expect(mapIdefixStatus("shipment_split")).toBe("Cancelled");
  });

  it("uploads stock and price by barcode and returns the batch id", async () => {
    const fake = seeded();
    const res = await idefix(fake).updateStockPrice([{ barcode: product(1).barcode, stock: 4, price: 99.999 }]);
    expect(res).toMatchObject({ applied: true, references: ["idx-1"] });
    const [write] = fake.writes("idefix");
    expect(write.body).toEqual({
      items: [{ barcode: product(1).barcode, inventoryQuantity: 4, price: 100, comparePrice: 0 }],
    });
    expect(fake.idefix.products[0].stock).toBe(4);
  });

  it("notifies picking, then invoiced with the invoice number", async () => {
    const fake = seeded();
    const a = idefix(fake);
    await a.updateOrderStatus({ externalId: "1001", status: "Picking" });
    await expect(a.updateOrderStatus({ externalId: "1001", status: "Invoiced" })).rejects.toThrow(/fatura numarası/);
    await a.updateOrderStatus({ externalId: "1001", status: "Invoiced", invoiceNumber: "ABC2026000000001" });
    expect(fake.idefix.orders[0].status).toBe("shipment_invoiced");
    expect(fake.writes("idefix").map((w) => w.body)).toEqual([
      { status: "picking" },
      { status: "invoiced", invoiceNumber: "ABC2026000000001" },
    ]);
    await expect(a.updateOrderStatus({ externalId: "1001", status: "Shipped" })).rejects.toThrow(/yalnızca/);
  });

  it("sends an invoice link and cancels unsupplied units, refusing a reason idefix does not list", async () => {
    const fake = seeded();
    const a = idefix(fake);
    await a.sendInvoiceLink({ externalId: "1001", orderNumber: "ORD-1", url: "https://fatura.example/1.pdf" });
    expect(fake.idefix.invoiceLinks["1001"]).toBe("https://fatura.example/1.pdf");
    const { items } = await a.fetchOrders();
    const unit = items.find((o) => o.externalId === "1001")!.lines[0];
    await expect(
      a.cancelOrderLines({
        externalId: "1001",
        lines: [{ lineId: unit.lineId!, quantity: 1 }],
        reason: "FORCE_MAJEURE",
      }),
    ).rejects.toThrow(/kabul etmiyor/);
    await a.cancelOrderLines({
      externalId: "1001",
      lines: [{ lineId: unit.lineId!, quantity: 1 }],
      reason: "OUT_OF_STOCK",
    });
    expect(fake.writes("idefix").at(-1)!.body).toEqual({ items: [{ id: Number(unit.lineId), reasonId: 500 }] });
    // The other unit moves to a new shipment under the same order number.
    const after = (await a.fetchOrders()).items.filter((o) => o.orderNumber === "ORD-1");
    expect(after.map((o) => [o.externalId, o.status, o.lines.length])).toEqual([
      ["1001", "Cancelled", 2],
      ["10019", "Created", 1],
    ]);
  });

  it("lists returns waiting for the seller and approves their lines", async () => {
    const fake = seeded();
    const a = idefix(fake);
    const [claim] = (await a.fetchClaims()).items;
    expect(claim).toMatchObject({ externalId: "241", status: "WAITING", rawStatus: "Satıcı onayı bekliyor" });
    await a.approveClaim({ externalId: claim.externalId, lineIds: claim.lines.map((l) => l.lineId) });
    expect(fake.writes("idefix").at(-1)!.body).toEqual({ claimLineIds: ["262"] });
    expect((await a.fetchClaims()).items[0].status).toBe("ACCEPTED");
  });

  it("reads questions and answers them with answer_body", async () => {
    const fake = seeded();
    const a = idefix(fake);
    const { items } = await a.fetchQuestions();
    expect(items.map((q) => q.status)).toEqual(["WAITING", "ANSWERED"]);
    expect(items[0].customerName).toBe("Ayşe Y.");
    await a.answerQuestion({ externalId: items[0].externalId, answer: "  Yarın kargoda.  " });
    expect(fake.writes("idefix").at(-1)!.body).toEqual({ answer_body: "Yarın kargoda." });
    await expect(a.answerQuestion({ externalId: "1", answer: " " })).rejects.toThrow(/karakter/);
  });

  it("writes nothing on a dry run", async () => {
    const fake = seeded();
    const a = idefix(fake);
    await a.updateStockPrice([{ barcode: product(1).barcode, stock: 0 }], { dryRun: true });
    await a.updateOrderStatus({ externalId: "1001", status: "Picking" }, { dryRun: true });
    await a.sendInvoiceLink({ externalId: "1001", orderNumber: "x", url: "https://a.example/f.pdf" }, { dryRun: true });
    await a.approveClaim({ externalId: "241", lineIds: ["262"] }, { dryRun: true });
    expect(fake.writes("idefix")).toEqual([]);
  });
});

describe("amazon adapter", () => {
  it("gets one LWA token and sends it as x-amz-access-token without signing", async () => {
    const fake = seeded();
    const before = tokenCalls.amazon;
    const a = amazon(fake);
    await a.fetchProducts();
    await a.fetchProducts();
    expect(tokenCalls.amazon - before).toBe(1);
    const call = fake.requests.find((r) => r.url.host === "sellingpartnerapi-eu.amazon.com")!;
    expect(call.headers["x-amz-access-token"]).toBeTruthy();
    expect(call.headers.Authorization).toBeUndefined();
    expect(call.url.searchParams.get("marketplaceIds")).toBe("A33AVAJ2PDY3EV");
  });

  it("fails clearly when the refresh token is wrong", async () => {
    const fake = seeded();
    const a = createAmazonAdapter({ ...FAKE_CREDENTIALS.amazon, refreshToken: "wrong" }, deps(fake));
    await expect(a.fetchProducts()).rejects.toThrow(/400/);
  });

  it("pages listings 20 at a time by SKU", async () => {
    const fake = seeded();
    const page = await amazon(fake).fetchProducts({ pageSize: 2 });
    expect(page.items.map((p) => [p.merchantSku, p.price, p.stock])).toEqual([
      ["SKU-1", 101, 10],
      ["SKU-2", 102, 20],
    ]);
    expect(page.nextCursor).toBe("2");
    expect((await amazon(fake).fetchProducts({ cursor: page.nextCursor })).items).toHaveLength(1);
  });

  it("reads merchant-fulfilled orders updated after the start, with exactly one date filter", async () => {
    const fake = seeded();
    const { items } = await amazon(fake).fetchOrders({ from: DEC_9 });
    const req = fake.requests.find((r) => r.url.pathname === "/orders/2026-01-01/orders")!;
    expect(req.url.searchParams.get("lastUpdatedAfter")).toBe(new Date(DEC_9).toISOString());
    expect(req.url.searchParams.has("createdAfter")).toBe(false);
    expect(req.url.searchParams.get("fulfilledBy")).toBe("MERCHANT");
    expect(items[0]).toMatchObject({
      externalId: "405-1111111-1111111",
      status: "Created",
      customerFirstName: "Ayşe",
      lines: [{ merchantSku: "SKU-1", quantity: 1, price: 101 }],
    });
    expect(items[1].status).toBe("Shipped");
    expect(mapAmazonStatus("UNFULFILLABLE")).toBe("Cancelled");
  });

  it("merges quantity and price into the listing with its product type", async () => {
    const fake = seeded();
    const res = await amazon(fake).updateStockPrice([{ barcode: "", merchantSku: "SKU-2", stock: 3, price: 89.5 }]);
    expect(res).toMatchObject({ applied: true, references: ["sub-SKU-2"] });
    const patch = fake.requests.find((r) => r.method === "PATCH")!;
    expect(patch.body).toEqual({
      productType: "PRODUCT",
      patches: [
        {
          op: "merge",
          path: "/attributes/fulfillment_availability",
          value: [{ fulfillment_channel_code: "DEFAULT", quantity: 3 }],
        },
        {
          op: "merge",
          path: "/attributes/purchasable_offer",
          value: [
            {
              currency: "TRY",
              audience: "ALL",
              marketplace_id: "A33AVAJ2PDY3EV",
              our_price: [{ schedule: [{ value_with_tax: 89.5 }] }],
            },
          ],
        },
      ],
    });
    expect(fake.amazon.products[1]).toMatchObject({ stock: 3, price: 89.5 });
  });

  it("throws when Amazon does not accept a patch, and needs a SKU", async () => {
    const fake = seeded();
    await expect(amazon(fake).updateStockPrice([{ barcode: "", merchantSku: "NOPE", stock: 1 }])).rejects.toThrow(
      /404/,
    );
    await expect(amazon(fake).updateStockPrice([{ barcode: "869" }])).rejects.toThrow(/SKU/);
    await amazon(fake).updateStockPrice([{ barcode: "", merchantSku: "SKU-1", stock: 0 }], { dryRun: true });
    expect(fake.writes("amazon")).toEqual([]);
  });
});

describe("ikas adapter", () => {
  it("accepts only a myikas store name, so the secret cannot go to another host", () => {
    expect(ikasStoreName("Deneme")).toBe("deneme");
    expect(ikasStoreName("https://deneme.myikas.com/admin")).toBe("deneme");
    for (const bad of ["evil.com", "deneme.myikas.com.evil.com", "a b", "", "-x"]) {
      expect(() => ikasStoreName(bad), bad).toThrow(/geçersiz/);
    }
  });

  it("gets a client-credentials token from the store and reads variants as products", async () => {
    const fake = seeded();
    const before = tokenCalls.ikas;
    const a = ikas(fake);
    const page = await a.fetchProducts({ pageSize: 1 });
    expect(tokenCalls.ikas - before).toBe(1);
    expect(page.items[0]).toMatchObject({
      externalId: "p1:v-p1",
      barcode: product(1).barcode,
      merchantSku: "SKU-1",
      price: 101,
      stock: 10,
    });
    expect(page.nextCursor).toBe("2");
    const second = await a.fetchProducts({ cursor: "2", pageSize: 1 });
    // A discounted variant: the sale price is discountPrice, the strike-through price sellPrice.
    expect(second.items[0]).toMatchObject({ price: 102, listPrice: 150 });
    expect(tokenCalls.ikas - before).toBe(1);
  });

  it("writes stock to the store's first location and prices to the variant", async () => {
    const fake = seeded();
    await ikas(fake).updateStockPrice([{ barcode: "", externalId: "p1:v-p1", stock: 7, price: 95, listPrice: 120 }]);
    const mutations = fake.writes("ikas").map((w) => (w.body as { variables: unknown }).variables);
    expect(mutations).toEqual([
      {
        input: {
          productStockLocationInputs: [{ productId: "p1", variantId: "v-p1", stockLocationId: "loc-1", stockCount: 7 }],
        },
      },
      {
        input: {
          variantPriceInputs: [{ productId: "p1", variantId: "v-p1", price: { sellPrice: 120, discountPrice: 95 } }],
        },
      },
    ]);
    expect(fake.ikas.products[0]).toMatchObject({ stock: 7, price: 95, listPrice: 120 });
  });

  it("turns GraphQL errors into failures instead of silent success", async () => {
    const fake = seeded();
    const a = createIkasAdapter({ ...FAKE_CREDENTIALS.ikas, stockLocationId: "other" }, deps(fake));
    await expect(a.updateStockPrice([{ barcode: "", externalId: "p1:v-p1", stock: 1 }])).rejects.toThrow(/reddetti/);
    await expect(a.updateStockPrice([{ barcode: "x" }])).rejects.toThrow(/kimliği eksik/);
  });

  it("reads orders and filters them by date", async () => {
    const fake = seeded();
    const { items } = await ikas(fake).fetchOrders({ from: Date.UTC(2026, 11, 10, 12, 2) });
    expect(items.map((o) => [o.orderNumber, o.status])).toEqual([["ORD-2", "Shipped"]]);
    expect(mapIkasStatus("", "CANCELLED")).toBe("Cancelled");
    expect(mapIkasStatus("REFUNDED", "CREATED")).toBe("Returned");
  });
});
