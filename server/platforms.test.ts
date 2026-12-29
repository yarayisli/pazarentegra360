import { randomBytes } from "node:crypto";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFakeMarketplaces,
  FAKE_CREDENTIALS,
  order,
  product,
  question,
  type FakeMarketplaces,
} from "./integrations/testing/fakeMarketplaces";
import { PLATFORMS } from "./integrations/platforms";
import { createTestApp } from "./testApp";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 }); // each test boots an embedded Postgres

const KEY = randomBytes(32).toString("base64");
const HOUR = 60 * 60 * 1000;

let savedKey: string | undefined;
let fake: FakeMarketplaces;
let close: (() => Promise<void>) | undefined;

const line = (i: number, extra: Record<string, number> = {}) => {
  const p = product(i);
  return { barcode: p.barcode, sku: p.sku, name: p.title, quantity: 1, price: p.price, ...extra };
};

beforeEach(() => {
  savedKey = process.env.CREDENTIALS_ENCRYPTION_KEY;
  process.env.CREDENTIALS_ENCRYPTION_KEY = KEY;
  fake = createFakeMarketplaces({
    idefix: {
      products: [product(1), product(2)],
      orders: [order(1, { status: "created", createdAt: Date.now() - HOUR, lines: [line(1, { commissionRate: 18 })] })],
      claims: [
        {
          id: "241",
          orderNumber: "ORD-1",
          status: "waiting_vendor_approve",
          createdAt: Date.now() - HOUR,
          reason: "Beğenmedim",
          items: [{ id: "262", barcode: product(1).barcode, sku: "SKU-1", name: "Ürün 1" }],
        },
      ],
      questions: [question(1, { createdAt: Date.now() - HOUR })],
    },
    amazon: {
      products: [product(1), product(3)],
      orders: [order(2, { number: "405-2222222-2222222", status: "UNSHIPPED", createdAt: Date.now() - HOUR })],
    },
    ikas: {
      products: [product(1), product(4)],
      orders: [order(3, { status: "UNFULFILLED", createdAt: Date.now() - HOUR })],
    },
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
  const connect = async (marketplace: "idefix" | "amazon" | "ikas") => {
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

describe("platform list", () => {
  it("serves every platform with its fields and support table, and needs a session", async () => {
    const t = await createTestApp({ marketplaceFetch: fake.fetch });
    close = t.close;
    expect((await request(t.app).get("/api/platforms")).status).toBe(401);
    const agent = await t.signUp();
    const res = await agent.get("/api/platforms");
    expect(res.status).toBe(200);
    expect(res.body.platforms.map((p: { code: string }) => p.code)).toEqual(PLATFORMS.map((p) => p.code));
    const idefix = res.body.platforms.find((p: { code: string }) => p.code === "idefix");
    expect(idefix).toMatchObject({
      name: "idefix",
      kind: "marketplace",
      connectable: true,
      supports: { stockPriceWrite: true, answers: true, claimApproval: true, settlements: false },
    });
    expect(idefix.orderOperations.map((o: { type: string }) => o.type)).toEqual([
      "PICKING",
      "INVOICED",
      "INVOICE_LINK",
      "CANCEL_LINES",
    ]);
    expect(idefix.fields.find((f: { key: string }) => f.key === "apiSecret")).toMatchObject({ secret: true });
    const hb = res.body.platforms.find((p: { code: string }) => p.code === "hepsiburada");
    expect(hb.supports.stockPriceWrite).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain(FAKE_CREDENTIALS.idefix.apiSecret);
  });
});

describe("new platforms end to end", () => {
  it("connects idefix with masked secrets and keeps unknown fields out", async () => {
    const { agent } = await setup();
    const created = await agent.post("/api/marketplace-accounts").send({
      marketplace: "idefix",
      config: { ...FAKE_CREDENTIALS.idefix, __proto__: { x: 1 }, other: "drop" },
    });
    expect(created.body.account.config.vendorId).toBe(FAKE_CREDENTIALS.idefix.vendorId);
    expect(created.body.account.config.apiSecret).toMatch(/^••••/);
    expect(created.body.account.config.other).toBeUndefined();
    const missing = await agent
      .post("/api/marketplace-accounts")
      .send({ marketplace: "amazon", config: { sellerId: "x" } });
    const tested = await agent.post(`/api/marketplace-accounts/${missing.body.account.id}/test`);
    expect(tested.status).toBe(400);
    expect(tested.body.error.message).toMatch(/clientId/);
  });

  it("syncs products and orders from idefix, Amazon and ikas into one catalog", async () => {
    const { agent, connect } = await setup();
    await connect("idefix");
    await connect("amazon");
    await connect("ikas");
    const sync = await agent.post("/api/sync").send({});
    expect(sync.status).toBe(200);
    for (const s of sync.body.summaries) expect(s.error, s.marketplace).toBeUndefined();
    const products = (await agent.get("/api/products")).body.products as { barcode: string; sku: string }[];
    // Product 1 is on all three: Amazon matches it by SKU, the others by barcode.
    expect(products.filter((p) => p.sku === "SKU-1")).toHaveLength(1);
    expect(products.map((p) => p.sku).sort()).toEqual(["SKU-1", "SKU-2", "SKU-3", "SKU-4"]);
    expect((await orderOf(agent, "idefix", "ORD-1")).packageStatus).toBe("Created");
    expect((await orderOf(agent, "amazon", "405-2222222-2222222")).packageStatus).toBe("Created");
    expect((await orderOf(agent, "ikas", "ORD-3")).packageStatus).toBe("Created");
    // Reading never writes to a platform.
    expect([...fake.writes("idefix"), ...fake.writes("amazon"), ...fake.writes("ikas")]).toEqual([]);
  });

  it("runs idefix order operations through the safety brake", async () => {
    const { agent, connect } = await setup();
    await connect("idefix");
    await agent.post("/api/sync").send({});
    const o = await orderOf(agent, "idefix", "ORD-1");
    const picking = await agent.post(`/api/orders/${o.id}/operations`).send({ type: "PICKING" });
    expect(picking.body.outcome).toBe("EXECUTED");
    expect(fake.idefix.orders[0].status).toBe("shipment_picking");

    const link = await agent
      .post(`/api/orders/${o.id}/operations`)
      .send({ type: "INVOICE_LINK", url: "https://fatura.example/ORD-1.pdf" });
    expect(link.body.outcome).toBe("PENDING");
    expect(fake.idefix.invoiceLinks["1001"]).toBeUndefined();
    expect((await agent.post(`/api/pending-actions/${link.body.action.id}/approve`)).status).toBe(200);
    expect(fake.idefix.invoiceLinks["1001"]).toBe("https://fatura.example/ORD-1.pdf");

    const cargo = await agent
      .post(`/api/orders/${o.id}/operations`)
      .send({ type: "CARGO_PROVIDER", cargoProvider: "ARASMP" });
    expect(cargo.body.error.code).toBe("NOT_SUPPORTED");
  });

  it("approves an idefix return only after confirmation and answers questions through the queue", async () => {
    const { agent, connect } = await setup();
    await connect("idefix");
    const sync = await agent.post("/api/sync").send({});
    expect(sync.body.summaries[0].claims).toEqual({ fetched: 1 });
    const [claim] = (await agent.get("/api/claims?status=WAITING")).body.claims;
    const queued = await agent.post(`/api/claims/${claim.id}/approve`).send({ restock: false });
    expect(queued.body.outcome).toBe("PENDING");
    expect(fake.idefix.claims[0].status).toBe("waiting_vendor_approve");
    await agent.post(`/api/pending-actions/${queued.body.action.id}/approve`);
    expect(fake.idefix.claims[0].status).toBe("approved");

    const [q] = (await agent.get("/api/questions")).body.questions;
    expect(q.marketplace).toBe("idefix");
    const answer = await agent.post(`/api/questions/${q.id}/answer`).send({ answer: "Yarın kargoya veriyoruz." });
    expect(answer.body.outcome).toBe("PENDING");
    expect(fake.idefix.questions[0].answer).toBeUndefined();
  });

  it("compares idefix commission with the seller's rate", async () => {
    const { agent, connect } = await setup();
    await connect("idefix");
    await agent.post("/api/sync").send({});
    await agent.put("/api/deductions/expectations").send({ marketplace: "idefix", commissionRate: 15, cargoFee: null });
    const audit = (await agent.get("/api/deductions/audit")).body;
    expect(audit.coverage.idefix.level).toBe("RATES_ONLY");
    const row = audit.orders.find((o: { orderNumber: string }) => o.orderNumber === "ORD-1");
    expect(row.commissionRates).toEqual([18]);
    expect(row.flags.map((f: { code: string }) => f.code)).toContain("COMMISSION_RATE_ABOVE_EXPECTED");
  });

  it("matches an Amazon product to a barcoded channel whichever syncs first, and pushes stock to both", async () => {
    const { agent, connect } = await setup();
    await connect("amazon");
    await connect("ikas");
    await agent.post("/api/sync").send({});
    const products = (await agent.get("/api/products")).body.products as {
      id: string;
      sku: string;
      barcode: string;
      channels: Record<string, unknown>;
    }[];
    // Amazon (no barcodes) synced first; ikas then gave product 1 its barcode instead of a duplicate.
    expect(products.filter((p) => p.sku === "SKU-1")).toHaveLength(1);
    const p1 = products.find((p) => p.sku === "SKU-1")!;
    expect(p1.barcode).toBe(product(1).barcode);
    expect(Object.keys(p1.channels).sort()).toEqual(["amazon", "ikas"]);
    const set = await agent.put(`/api/products/${p1.id}/stock`).send({ stock: 3 });
    expect(set.status).toBe(200);
    expect(fake.amazon.products[0].stock).toBe(3);
    expect(fake.ikas.products[0].stock).toBe(3);
    await agent.put(`/api/products/${p1.id}/stock`).send({ stock: 0 });
    expect(fake.amazon.products[0].stock).toBe(3);
    const pending = (await agent.get("/api/pending-actions")).body.actions;
    expect(pending.filter((a: { status: string }) => a.status === "PENDING").length).toBeGreaterThanOrEqual(2);
  });
});
