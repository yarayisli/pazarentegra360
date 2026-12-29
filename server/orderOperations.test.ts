import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMarketplaceRegistry } from "./integrations/adapters";
import {
  createFakeMarketplaces,
  FAKE_CREDENTIALS,
  fakeLineId,
  order,
  product,
  type FakeMarketplaces,
} from "./integrations/testing/fakeMarketplaces";
import { OPERATION_METHOD, ORDER_OPERATIONS } from "./services/orderOperations";
import { createTestApp } from "./testApp";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 }); // each test boots an embedded Postgres

const KEY = randomBytes(32).toString("base64");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

let savedKey: string | undefined;
let fake: FakeMarketplaces;
let close: (() => Promise<void>) | undefined;

const line = (i: number, quantity = 1, extra: Record<string, number> = {}) => {
  const p = product(i);
  return { barcode: p.barcode, sku: p.sku, name: p.title, quantity, price: p.price, ...extra };
};

beforeEach(() => {
  savedKey = process.env.CREDENTIALS_ENCRYPTION_KEY;
  process.env.CREDENTIALS_ENCRYPTION_KEY = KEY;
  fake = createFakeMarketplaces({
    trendyol: { products: [product(1), product(2)] },
    n11: { products: [product(1), product(2)] },
    hepsiburada: { products: [product(1)] },
  });
});

afterEach(async () => {
  if (savedKey === undefined) delete process.env.CREDENTIALS_ENCRYPTION_KEY;
  else process.env.CREDENTIALS_ENCRYPTION_KEY = savedKey;
  await close?.();
  close = undefined;
});

async function setup() {
  const t = await createTestApp({ marketplaceFetch: fake.fetch });
  close = t.close;
  const agent = await t.signUp();
  const connect = async (marketplace: "trendyol" | "n11" | "hepsiburada") => {
    const created = await agent
      .post("/api/marketplace-accounts")
      .send({ marketplace, config: { ...FAKE_CREDENTIALS[marketplace] } });
    expect(created.status).toBe(201);
    const tested = await agent.post(`/api/marketplace-accounts/${created.body.account.id}/test`);
    expect(tested.body.status).toBe("CONNECTED");
    return created.body.account.id as string;
  };
  return { t, agent, connect };
}

type Agent = Awaited<ReturnType<typeof setup>>["agent"];
const orderOf = async (agent: Agent, marketplace: string, number: string) =>
  (await agent.get(`/api/orders?marketplace=${marketplace}`)).body.orders.find(
    (o: { orderNumber: string }) => o.orderNumber === number,
  );
const productStock = async (agent: Agent, barcode: string) =>
  (await agent.get("/api/products")).body.products.find((p: { barcode: string }) => p.barcode === barcode).totalStock;
const operate = (agent: Agent, orderId: string, body: Record<string, unknown>) =>
  agent.post(`/api/orders/${orderId}/operations`).send(body);

describe("order operations", () => {
  it("keeps the supported-operations table in step with what each adapter implements", () => {
    const registry = createMarketplaceRegistry({ fetch: fake.fetch });
    for (const marketplace of ["trendyol", "n11", "hepsiburada"] as const) {
      const adapter = registry.create(marketplace, { config: { ...FAKE_CREDENTIALS[marketplace] } });
      const supported = (Object.keys(OPERATION_METHOD) as (keyof typeof OPERATION_METHOD)[]).filter((op) =>
        ORDER_OPERATIONS[marketplace].includes(op),
      );
      for (const op of supported) expect(adapter.capabilities.has(OPERATION_METHOD[op])).toBe(true);
    }
  });

  it("notifies Picking and Invoiced on Trendyol at once, and tells which operations each marketplace has", async () => {
    fake.trendyol.orders.push(order(1, { createdAt: Date.now() - HOUR, lines: [line(1), line(2, 2)] }));
    const { agent, connect } = await setup();
    await connect("trendyol");
    await agent.post("/api/sync").send({});
    const o = await orderOf(agent, "trendyol", "ORD-1");

    const ops = (await agent.get("/api/order-operations")).body;
    expect(ops.operations.hepsiburada).toEqual([]);
    expect(ops.operations.n11).toEqual(["PICKING", "INVOICE_LINK"]);
    expect(ops.cargoProviders.trendyol).toContainEqual({ code: "ARASMP", name: "Aras Kargo" });

    expect((await operate(agent, o.id, { type: "INVOICED" })).status).toBe(409); // Picking comes first
    const picking = await operate(agent, o.id, { type: "PICKING" });
    expect(picking.status).toBe(202);
    expect(picking.body.outcome).toBe("EXECUTED");
    expect(fake.writes("trendyol")[0].body).toEqual({
      lines: [
        { lineId: fakeLineId("1001", 0), quantity: 1 },
        { lineId: fakeLineId("1001", 1), quantity: 2 },
      ],
      params: {},
      status: "Picking",
    });
    expect((await orderOf(agent, "trendyol", "ORD-1")).packageStatus).toBe("Picking");

    expect((await operate(agent, o.id, { type: "INVOICED", invoiceNumber: "kısa" })).status).toBe(400);
    const invoiced = await operate(agent, o.id, { type: "INVOICED", invoiceNumber: "PZE2026000000001" });
    expect(invoiced.body.outcome).toBe("EXECUTED");
    expect(fake.trendyol.orders[0].status).toBe("Invoiced");
    const events = (await agent.get("/api/orders/events")).body;
    expect(JSON.stringify(events)).toContain("Invoiced");
  });

  it("changes the Trendyol cargo provider at once and refuses it where the API has no such service", async () => {
    fake.trendyol.orders.push(order(1, { createdAt: Date.now() - HOUR }));
    fake.n11.orders.push(order(2, { createdAt: Date.now() - HOUR }));
    fake.hepsiburada.orders.push(order(3, { status: "Open", createdAt: Date.now() - HOUR }));
    const { agent, connect } = await setup();
    await connect("trendyol");
    await connect("n11");
    await connect("hepsiburada");
    await agent.post("/api/sync").send({});
    const ty = await orderOf(agent, "trendyol", "ORD-1");
    expect((await operate(agent, ty.id, { type: "CARGO_PROVIDER", cargoProvider: "XYZ" })).status).toBe(400);
    const changed = await operate(agent, ty.id, { type: "CARGO_PROVIDER", cargoProvider: "ARASMP" });
    expect(changed.body.outcome).toBe("EXECUTED");
    expect(fake.trendyol.orders[0].cargoProvider).toBe("ARASMP");

    const n11 = await orderOf(agent, "n11", "ORD-2");
    const refused = await operate(agent, n11.id, { type: "CARGO_PROVIDER", cargoProvider: "ARASMP" });
    expect(refused.status).toBe(400);
    expect(refused.body.error.code).toBe("NOT_SUPPORTED");
    const hb = await orderOf(agent, "hepsiburada", "ORD-3");
    expect((await operate(agent, hb.id, { type: "PICKING" })).body.error.code).toBe("NOT_SUPPORTED");
    expect(fake.writes("hepsiburada")).toEqual([]);
  });

  it("queues invoice links for approval and sends them only after it", async () => {
    fake.trendyol.orders.push(order(1, { createdAt: Date.now() - HOUR }));
    const { agent, connect } = await setup();
    await connect("trendyol");
    await agent.post("/api/sync").send({});
    const o = await orderOf(agent, "trendyol", "ORD-1");
    const url = "https://fatura.example/ORD-1.pdf";
    expect((await operate(agent, o.id, { type: "INVOICE_LINK", url: "http://fatura.example/1.pdf" })).status).toBe(400);

    const queued = await operate(agent, o.id, { type: "INVOICE_LINK", url });
    expect(queued.body.outcome).toBe("PENDING");
    expect(fake.writes("trendyol")).toEqual([]);
    const again = await operate(agent, o.id, { type: "INVOICE_LINK", url });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("ALREADY_QUEUED");

    expect((await agent.post(`/api/pending-actions/${queued.body.action.id}/approve`)).status).toBe(200);
    expect(fake.trendyol.invoiceLinks["1001"]).toBe(url);
    const audit = (await agent.get("/api/audit-logs")).body;
    expect(JSON.stringify(audit)).toContain("order.operation.submit");
  });

  it("cancels an unsupplied line only after approval and gives its stock back on the next sync", async () => {
    const { agent, connect } = await setup();
    await connect("trendyol");
    await agent.post("/api/sync").send({}); // baseline
    fake.trendyol.orders.push(order(5, { createdAt: Date.now() - HOUR, lines: [line(1, 2), line(2, 1)] }));
    await agent.post("/api/sync").send({});
    expect(await productStock(agent, product(1).barcode)).toBe(8);
    const o = await orderOf(agent, "trendyol", "ORD-5");

    const firstLine = String(fakeLineId("1005", 0));
    expect((await operate(agent, o.id, { type: "CANCEL_LINES", lineIds: ["99"], reason: "OUT_OF_STOCK" })).status).toBe(
      400,
    );
    const queued = await operate(agent, o.id, { type: "CANCEL_LINES", lineIds: [firstLine], reason: "OUT_OF_STOCK" });
    expect(queued.body.outcome).toBe("PENDING");
    const before = fake.writes("trendyol").length;
    await agent.post(`/api/pending-actions/${queued.body.action.id}/approve`);
    const cancel = fake.writes("trendyol")[before];
    expect(cancel.url.pathname).toContain("/shipment-packages/1005/items/unsupplied");
    expect(cancel.body).toEqual({ lines: [{ lineId: Number(firstLine), quantity: 2 }], reasonId: 500 });

    // The next sync sees the old package cancelled (stock back) and the new package with the rest.
    await agent.post("/api/sync").send({ scope: "orders" });
    expect((await orderOf(agent, "trendyol", "ORD-5")).packageStatus).toBeDefined();
    expect(await productStock(agent, product(1).barcode)).toBe(10);
    expect(await productStock(agent, product(2).barcode)).toBe(19);
  });

  it("approves Created n11 lines as Picking", async () => {
    fake.n11.orders.push(order(2, { createdAt: Date.now() - HOUR }));
    const { agent, connect } = await setup();
    await connect("n11");
    await agent.post("/api/sync").send({});
    const o = await orderOf(agent, "n11", "ORD-2");
    const res = await operate(agent, o.id, { type: "PICKING" });
    expect(res.body.outcome).toBe("EXECUTED");
    expect(fake.n11.orders[0].status).toBe("Picking");
  });

  it("does not let one tenant operate on another tenant's order", async () => {
    fake.trendyol.orders.push(order(1, { createdAt: Date.now() - HOUR }));
    const { t, agent, connect } = await setup();
    await connect("trendyol");
    await agent.post("/api/sync").send({});
    const o = await orderOf(agent, "trendyol", "ORD-1");
    const other = await t.signUp("other@example.com");
    const res = await operate(other, o.id, { type: "PICKING" });
    expect(res.status).toBe(404);
    expect(fake.writes("trendyol")).toEqual([]);
  });
});

describe("returns", () => {
  const claim = (overrides: Record<string, unknown> = {}) => ({
    id: "c-1",
    orderNumber: "ORD-1",
    status: "WaitingInAction",
    createdAt: Date.now() - DAY,
    reason: "Beden uymadı",
    items: [
      { id: "ci-1", barcode: product(1).barcode, sku: "SKU-1", name: "Ürün 1" },
      { id: "ci-2", barcode: product(1).barcode, sku: "SKU-1", name: "Ürün 1" },
    ],
    ...overrides,
  });

  it("reads returns, approves one only after confirmation, and puts the items back into stock once", async () => {
    fake.trendyol.claims.push(claim());
    const { agent, connect } = await setup();
    await connect("trendyol");
    const sync = await agent.post("/api/sync").send({});
    expect(sync.body.summaries[0].claims).toEqual({ fetched: 1 });
    const [c] = (await agent.get("/api/claims?status=WAITING")).body.claims;
    expect(c).toMatchObject({ marketplace: "trendyol", orderNumber: "ORD-1", status: "WAITING", restocked: false });
    expect(c.lines).toHaveLength(2);
    expect((await agent.get("/api/claims?status=nope")).status).toBe(400);

    const queued = await agent.post(`/api/claims/${c.id}/approve`).send({ restock: true });
    expect(queued.status).toBe(202);
    expect(queued.body.outcome).toBe("PENDING");
    expect(fake.writes("trendyol")).toEqual([]);
    expect((await agent.post(`/api/claims/${c.id}/approve`).send({ restock: true })).status).toBe(409);
    expect((await agent.get("/api/claims")).body.claims[0].awaitingApproval).toBe(true);

    expect(await productStock(agent, product(1).barcode)).toBe(10);
    await agent.post(`/api/pending-actions/${queued.body.action.id}/approve`);
    expect(fake.trendyol.claims[0].status).toBe("Accepted");
    expect(await productStock(agent, product(1).barcode)).toBe(12);
    const after = (await agent.get("/api/claims")).body.claims[0];
    expect(after).toMatchObject({ status: "ACCEPTED", restocked: true });
    // Reading the claim again changes nothing.
    await agent.post("/api/sync").send({ scope: "claims" });
    expect(await productStock(agent, product(1).barcode)).toBe(12);
    expect((await agent.post(`/api/claims/${c.id}/approve`).send({ restock: true })).status).toBe(409);
  });

  it("approves an n11 return without touching stock when the seller says not to restock", async () => {
    fake.n11.claims.push(
      claim({
        id: "71",
        status: "REQUESTED",
        items: [{ id: "71", barcode: "", sku: "", name: "Ürün 1", productId: "1" }],
      }),
    );
    const { agent, connect } = await setup();
    await connect("n11");
    await agent.post("/api/sync").send({});
    const [c] = (await agent.get("/api/claims")).body.claims;
    const queued = await agent.post(`/api/claims/${c.id}/approve`).send({ restock: false });
    await agent.post(`/api/pending-actions/${queued.body.action.id}/approve`);
    expect(fake.n11.claims[0].status).toBe("APPROVED");
    expect(await productStock(agent, product(1).barcode)).toBe(10);
  });

  it("keeps the sync working when the return read fails", async () => {
    const { agent, connect } = await setup();
    await connect("n11");
    fake.n11SoapFailure = "Servis geçici olarak kullanılamıyor";
    const [summary] = (await agent.post("/api/sync").send({})).body.summaries;
    expect(summary.error).toBeUndefined();
    expect(summary.claimsError).toMatch(/kullanılamıyor/);
  });
});

describe("deduction audit", () => {
  it("compares Trendyol commission and cargo deductions per order with what the seller agreed", async () => {
    const now = Date.now();
    fake.trendyol.orders.push(
      order(1, { createdAt: now - 3 * DAY }),
      order(2, { createdAt: now - 3 * DAY, number: "ORD-2" }),
    );
    fake.trendyol.settlements.push(
      {
        id: "s1",
        transactionType: "Sale",
        orderNumber: "ORD-1",
        barcode: product(1).barcode,
        debt: 0,
        credit: 1000,
        commissionRate: 15,
        commissionAmount: 150,
        sellerRevenue: 850,
        transactionDate: now - 2 * DAY,
      },
      {
        id: "s2",
        transactionType: "Sale",
        orderNumber: "ORD-2",
        barcode: product(1).barcode,
        debt: 0,
        credit: 500,
        commissionRate: 12,
        commissionAmount: 60,
        sellerRevenue: 440,
        transactionDate: now - 20 * DAY,
      },
    );
    fake.trendyol.deductions.push(
      { id: "K1", transactionType: "Kargo Fatura", debt: 125, credit: 0, transactionDate: now - DAY },
      {
        id: "P1",
        transactionType: "Platform Hizmet Bedeli",
        description: "Aralık",
        debt: 30,
        credit: 0,
        transactionDate: now - DAY,
      },
    );
    fake.trendyol.cargoInvoices.K1 = [
      { parcelUniqueId: 1, orderNumber: "ORD-1", amount: 60, desi: 3, shipmentPackageType: "Gönderi Kargo Bedeli" },
      { parcelUniqueId: 2, orderNumber: "ORD-2", amount: 40, desi: 2, shipmentPackageType: "Gönderi Kargo Bedeli" },
      { parcelUniqueId: 3, orderNumber: "ORD-2", amount: 25, desi: 2, shipmentPackageType: "İade Kargo Bedeli" },
    ];
    const { agent, connect } = await setup();
    await connect("trendyol");
    const sync = await agent.post("/api/sync").send({});
    expect(sync.body.summaries[0].settlements.fetched).toBeGreaterThan(0);
    // Reading the statement only reads.
    expect(fake.writes("trendyol")).toEqual([]);
    const windows = fake.requests.filter((r) => r.url.pathname.endsWith("/settlements"));
    expect(windows.length).toBe(2); // 30 days in 15-day windows

    const save = await agent
      .put("/api/deductions/expectations")
      .send({ marketplace: "trendyol", commissionRate: 12, cargoFee: 45, tolerance: 1 });
    expect(save.status).toBe(200);
    expect((await agent.put("/api/deductions/expectations").send({ marketplace: "x" })).status).toBe(400);

    const audit = (await agent.get("/api/deductions/audit")).body;
    expect(audit.coverage.trendyol.level).toBe("FULL");
    expect(audit.coverage.n11.level).toBe("RATES_ONLY");
    expect(audit.coverage.hepsiburada.level).toBe("NONE");
    const one = audit.orders.find((o: { orderNumber: string }) => o.orderNumber === "ORD-1");
    expect(one).toMatchObject({ sale: 1000, commission: 150, expectedCommission: 120, cargo: 60, expectedCargo: 45 });
    expect(one.flags.map((f: { code: string }) => f.code).sort()).toEqual([
      "CARGO_ABOVE_AGREED",
      "COMMISSION_ABOVE_EXPECTED",
      "COMMISSION_RATE_ABOVE_EXPECTED",
    ]);
    expect(one.flags.find((f: { code: string }) => f.code === "COMMISSION_ABOVE_EXPECTED").amount).toBe(30);
    const two = audit.orders.find((o: { orderNumber: string }) => o.orderNumber === "ORD-2");
    expect(two).toMatchObject({ commission: 60, cargo: 40, returnCargo: 25 });
    expect(two.flags.map((f: { code: string }) => f.code)).toEqual(["RETURN_CARGO"]);
    expect(audit.orders[0].orderNumber).toBe("ORD-1"); // flagged first

    const platform = audit.deductions.find((d: { id: string }) => d.id === "P1");
    expect(platform.flag).toMatchObject({ code: "UNEXPLAINED_DEDUCTION", amount: 30 });
    expect(audit.deductions.find((d: { id: string }) => d.id === "K1").flag).toBeNull();
    expect(audit.summary).toMatchObject({ flaggedOrders: 1, unexplained: 30, cargo: 125 });
  });

  it("flags a cargo invoice whose items do not add up", async () => {
    const now = Date.now();
    fake.trendyol.deductions.push({
      id: "K9",
      transactionType: "Kargo Fatura",
      debt: 100,
      credit: 0,
      transactionDate: now - DAY,
    });
    fake.trendyol.cargoInvoices.K9 = [
      { parcelUniqueId: 1, orderNumber: "ORD-9", amount: 60, desi: 3, shipmentPackageType: "Gönderi Kargo Bedeli" },
    ];
    const { agent, connect } = await setup();
    await connect("trendyol");
    await agent.post("/api/sync").send({});
    const audit = (await agent.get("/api/deductions/audit")).body;
    expect(audit.deductions[0].flag).toMatchObject({ code: "CARGO_INVOICE_MISMATCH", amount: 40 });
    const unknown = audit.orders.find((o: { orderNumber: string }) => o.orderNumber === "ORD-9");
    expect(unknown.flags.map((f: { code: string }) => f.code)).toContain("UNKNOWN_ORDER");
  });

  it("checks n11 commission rates from the order lines, as estimates", async () => {
    fake.n11.orders.push(
      order(3, {
        createdAt: Date.now() - HOUR,
        lines: [line(1, 2, { commissionRate: 20, campaignCommissionRate: 2 })],
      }),
    );
    const { agent, connect } = await setup();
    await connect("n11");
    await agent.post("/api/sync").send({});
    await agent.put("/api/deductions/expectations").send({ marketplace: "n11", commissionRate: 15, cargoFee: null });
    const audit = (await agent.get("/api/deductions/audit")).body;
    const [o] = audit.orders;
    expect(o).toMatchObject({ marketplace: "n11", estimated: true, commissionRates: [18], sale: 202 });
    expect(o.flags.map((f: { code: string }) => f.code)).toEqual(["COMMISSION_RATE_ABOVE_EXPECTED"]);
  });

  it("keeps each tenant's statement to itself", async () => {
    fake.trendyol.deductions.push({
      id: "P1",
      transactionType: "Reklam",
      debt: 30,
      credit: 0,
      transactionDate: Date.now() - DAY,
    });
    const { t, agent, connect } = await setup();
    await connect("trendyol");
    await agent.post("/api/sync").send({});
    const other = await t.signUp("other@example.com");
    const audit = (await other.get("/api/deductions/audit")).body;
    expect(audit.deductions).toEqual([]);
    expect(audit.orders).toEqual([]);
  });
});
