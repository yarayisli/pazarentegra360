import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { marketplaceAccounts } from "./db/schema";
import {
  createFakeMarketplaces,
  FAKE_CREDENTIALS,
  order,
  product,
  type FakeMarketplaces,
} from "./integrations/testing/fakeMarketplaces";
import { createMarketplaceRegistry } from "./integrations/adapters";
import { createSyncMarketplacesJob } from "./jobs/syncMarketplaces";
import { createAccountAdapterResolver, AccountNotFoundError } from "./services/accountAdapters";
import { externalIdToNumber, setChannelPrice, SUPERSEDED_NOTE, syncAllAccounts } from "./services/catalogSync";
import { createTestApp } from "./testApp";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 }); // each test boots an embedded Postgres

const KEY = randomBytes(32).toString("base64");
const HOUR = 60 * 60 * 1000;

let savedKey: string | undefined;
let t: Awaited<ReturnType<typeof createTestApp>>;
let fake: FakeMarketplaces;

const seed = () => {
  const recent = (i: number, status: string) =>
    order(i, { status, createdAt: Date.now() - (10 - i) * HOUR, lines: [line(1, 1)] });
  return createFakeMarketplaces({
    trendyol: { products: [product(1), product(2)], orders: [recent(1, "Created"), recent(2, "Picking")] },
    n11: { products: [product(1), product(2)], orders: [recent(3, "Created")] },
    hepsiburada: { products: [product(1)], orders: [recent(4, "Open")] },
  });
};

function line(productNo: number, quantity: number) {
  const p = product(productNo);
  return { barcode: p.barcode, sku: p.sku, name: p.title, quantity, price: p.price };
}

beforeEach(async () => {
  savedKey = process.env.CREDENTIALS_ENCRYPTION_KEY;
  process.env.CREDENTIALS_ENCRYPTION_KEY = KEY;
  fake = seed();
  t = await createTestApp({ marketplaceFetch: fake.fetch });
});

afterEach(async () => {
  if (savedKey === undefined) delete process.env.CREDENTIALS_ENCRYPTION_KEY;
  else process.env.CREDENTIALS_ENCRYPTION_KEY = savedKey;
  await t.close();
});

type Agent = Awaited<ReturnType<typeof t.signUp>>;

async function connect(agent: Agent, marketplace: "trendyol" | "n11" | "hepsiburada") {
  const created = await agent
    .post("/api/marketplace-accounts")
    .send({ marketplace, config: { ...FAKE_CREDENTIALS[marketplace] } });
  expect(created.status).toBe(201);
  const tested = await agent.post(`/api/marketplace-accounts/${created.body.account.id}/test`);
  expect(tested.body.status).toBe("CONNECTED");
  return created.body.account.id as string;
}

async function connectAll(agent: Agent) {
  return {
    trendyol: await connect(agent, "trendyol"),
    n11: await connect(agent, "n11"),
    hepsiburada: await connect(agent, "hepsiburada"),
  };
}

const productByBarcode = async (agent: Agent, barcode: string) =>
  (await agent.get("/api/products")).body.products.find((p: { barcode: string }) => p.barcode === barcode);

describe("catalog sync over the API", () => {
  it("imports products and orders from all three marketplaces without moving stock on the first sync", async () => {
    const agent = await t.signUp();
    await connectAll(agent);
    const res = await agent.post("/api/sync").send({});
    expect(res.status).toBe(200);
    expect(res.body.summaries).toHaveLength(3);
    for (const s of res.body.summaries) {
      expect(s.error).toBeUndefined();
      expect(s.orders.baseline).toBe(true);
    }

    const { products } = (await agent.get("/api/products")).body;
    expect(products).toHaveLength(2);
    const p1 = products.find((p: { sku: string }) => p.sku === "SKU-1");
    expect(p1.totalStock).toBe(10);
    expect(Object.keys(p1.channels).sort()).toEqual(["hepsiburada", "n11", "trendyol"]);
    expect(p1.channels.trendyol).toMatchObject({ price: 101, listPrice: 121, stock: 10 });

    const { orders } = (await agent.get("/api/orders")).body;
    expect(orders).toHaveLength(4);
    expect(orders.map((o: { marketplace: string }) => o.marketplace).sort()).toEqual([
      "hepsiburada",
      "n11",
      "trendyol",
      "trendyol",
    ]);
    const tyOrder = orders.find((o: { orderNumber: string }) => o.orderNumber === "ORD-1");
    expect(tyOrder).toMatchObject({ packageStatus: "Created", customerFirstName: "Ayşe", totalPrice: 101 });
    expect(tyOrder.lines).toEqual([expect.objectContaining({ merchantSku: "SKU-1", quantity: 1, price: 101 })]);
    expect((await agent.get("/api/orders?marketplace=n11")).body.orders).toHaveLength(1);
    expect((await agent.get("/api/orders?status=Picking")).body.orders).toHaveLength(1);

    // Reading never writes to a marketplace.
    expect([...fake.writes("trendyol"), ...fake.writes("n11"), ...fake.writes("hepsiburada")]).toEqual([]);
  });

  it("drops master stock when a new order arrives and pushes it to every channel", async () => {
    const agent = await t.signUp();
    await connectAll(agent);
    await agent.post("/api/sync").send({});

    fake.trendyol.orders.push(order(9, { createdAt: Date.now() - 60_000, lines: [line(1, 3)] }));
    fake.n11.orders[0].status = "Shipped"; // status change on an existing order
    const res = await agent.post("/api/sync").send({});
    const ty = res.body.summaries.find((s: { marketplace: string }) => s.marketplace === "trendyol");
    expect(ty.orders).toMatchObject({ baseline: false, created: 1 });
    // Hepsiburada is read-only until its write endpoints are verified (ADR 0019).
    expect(ty.stockPush.map((p: { marketplace: string; outcome: string }) => [p.marketplace, p.outcome])).toEqual([
      ["trendyol", "EXECUTED"],
      ["n11", "EXECUTED"],
    ]);
    const n11 = res.body.summaries.find((s: { marketplace: string }) => s.marketplace === "n11");
    expect(n11.orders.statusChanged).toBe(1);

    expect((await productByBarcode(agent, product(1).barcode)).totalStock).toBe(7);
    expect(fake.trendyol.products[0].stock).toBe(7);
    expect(fake.n11.products[0].stock).toBe(7);
    expect(fake.hepsiburada.products[0].stock).toBe(10);
    expect(fake.writes("hepsiburada")).toEqual([]);
    // Product 2 had no order, so it was not touched anywhere.
    expect(fake.trendyol.products[1].stock).toBe(20);

    const shipped = (await agent.get("/api/orders?marketplace=n11")).body.orders[0];
    expect(shipped.packageStatus).toBe("Shipped");
    // Syncing again changes nothing: the order is already known.
    const again = await agent.post("/api/marketplace-accounts/" + ty.accountId + "/sync").send({ scope: "orders" });
    expect(again.body.summary.orders.created).toBe(0);
    expect((await productByBarcode(agent, product(1).barcode)).totalStock).toBe(7);
  });

  it("sets master stock from the panel and pushes it; zero stock waits for approval", async () => {
    const agent = await t.signUp();
    await connectAll(agent);
    await agent.post("/api/sync").send({ scope: "products" });
    const p1 = await productByBarcode(agent, product(1).barcode);

    const set = await agent.put(`/api/products/${p1.id}/stock`).send({ stock: 4 });
    expect(set.status).toBe(200);
    expect(set.body.results.map((r: { outcome: string }) => r.outcome)).toEqual(["EXECUTED", "EXECUTED"]);
    expect(fake.n11.products[0].stock).toBe(4);
    expect(fake.writes("n11")[0].body).toMatchObject({ payload: { skus: [{ stockCode: "SKU-1", quantity: 4 }] } });

    const writesBefore = fake.requests.filter((r) => r.method !== "GET").length;
    const zero = await agent.put(`/api/products/${p1.id}/stock`).send({ stock: 0 });
    expect(zero.body.results.map((r: { outcome: string }) => r.outcome)).toEqual(["PENDING", "PENDING"]);
    expect(fake.requests.filter((r) => r.method !== "GET").length).toBe(writesBefore);
    expect(fake.trendyol.products[0].stock).toBe(4);
    const pending = (await agent.get("/api/pending-actions")).body;
    expect(pending.actions.filter((a: { status: string }) => a.status === "PENDING")).toHaveLength(2);
    // Setting 0 again does not queue a second, identical wait.
    await agent.put(`/api/products/${p1.id}/stock`).send({ stock: 0 });
    expect(
      (await agent.get("/api/pending-actions")).body.actions.filter((a: { status: string }) => a.status === "PENDING"),
    ).toHaveLength(2);

    // Approving one sends it to that marketplace.
    const tyAction = zero.body.results.find((r: { marketplace: string }) => r.marketplace === "trendyol").actionId;
    const approved = await agent.post(`/api/pending-actions/${tyAction}/approve`);
    expect(approved.status).toBe(200);
    expect(fake.trendyol.products[0].stock).toBe(0);

    // Back to 4: only Trendyol (now at 0 after approval) needs a write; n11 still holds 4.
    const same = await agent.put(`/api/products/${p1.id}/stock`).send({ stock: 4 });
    expect(
      same.body.results.map((r: { marketplace: string; outcome: string }) => [r.marketplace, r.outcome]).sort(),
    ).toEqual([
      ["n11", "UP_TO_DATE"],
      ["trendyol", "EXECUTED"],
    ]);
    expect(fake.trendyol.products[0].stock).toBe(4);
    // n11's old wait for 0 is closed, so approving it later can't put back the stale value.
    const n11Wait = zero.body.results.find((r: { marketplace: string }) => r.marketplace === "n11").actionId;
    const closed = (await agent.get("/api/pending-actions")).body.actions.find((a: { id: string }) => a.id === n11Wait);
    expect(closed).toMatchObject({ status: "EXPIRED", error: SUPERSEDED_NOTE });
    expect((await agent.post(`/api/pending-actions/${n11Wait}/approve`)).status).toBe(409);
    expect(fake.n11.products[0].stock).toBe(4);
  });

  it("rejecting a zero-stock wait puts master stock back and closes the other channels' waits", async () => {
    const agent = await t.signUp();
    await connectAll(agent);
    await agent.post("/api/sync").send({ scope: "products" });
    const p1 = await productByBarcode(agent, product(1).barcode);
    await agent.put(`/api/products/${p1.id}/stock`).send({ stock: 6 });
    expect(fake.trendyol.products[0].stock).toBe(6);

    const zero = await agent.put(`/api/products/${p1.id}/stock`).send({ stock: 0 });
    expect((await productByBarcode(agent, product(1).barcode)).totalStock).toBe(0);
    const tyWait = zero.body.results.find((r: { marketplace: string }) => r.marketplace === "trendyol").actionId;
    const n11Wait = zero.body.results.find((r: { marketplace: string }) => r.marketplace === "n11").actionId;

    const rejected = await agent.post(`/api/pending-actions/${tyWait}/reject`);
    expect(rejected.status).toBe(200);
    // A rejection undoes the edit: master stock is 6 again, like every channel.
    expect((await productByBarcode(agent, product(1).barcode)).totalStock).toBe(6);
    expect(fake.trendyol.products[0].stock).toBe(6);
    expect(fake.n11.products[0].stock).toBe(6);
    const n11 = (await agent.get("/api/pending-actions")).body.actions.find((a: { id: string }) => a.id === n11Wait);
    expect(n11.status).toBe("EXPIRED");
    expect((await agent.post(`/api/pending-actions/${n11Wait}/approve`)).status).toBe(409);

    // The next sync has nothing to send.
    const writesBefore = fake.requests.filter((r) => r.method !== "GET").length;
    await agent.post("/api/sync").send({ scope: "orders" });
    expect(fake.requests.filter((r) => r.method !== "GET").length).toBe(writesBefore);
  });

  it("a rejected zero-stock wait does not undo a newer stock edit", async () => {
    const agent = await t.signUp();
    await connectAll(agent);
    await agent.post("/api/sync").send({ scope: "products" });
    const p1 = await productByBarcode(agent, product(1).barcode);
    await agent.put(`/api/products/${p1.id}/stock`).send({ stock: 6 });
    const zero = await agent.put(`/api/products/${p1.id}/stock`).send({ stock: 0 });
    const tyWait = zero.body.results.find((r: { marketplace: string }) => r.marketplace === "trendyol").actionId;
    await agent.put(`/api/products/${p1.id}/stock`).send({ stock: 9 });
    // The newer value already closed the wait, so it can no longer be rejected.
    expect((await agent.post(`/api/pending-actions/${tyWait}/reject`)).status).toBe(409);
    expect((await productByBarcode(agent, product(1).barcode)).totalStock).toBe(9);
  });

  it("changes a channel price; a big drop waits for approval", async () => {
    const agent = await t.signUp();
    await connectAll(agent);
    await agent.post("/api/sync").send({ scope: "products" });
    const p1 = await productByBarcode(agent, product(1).barcode);

    const up = await agent.put(`/api/products/${p1.id}/price`).send({ marketplace: "n11", price: 105 });
    expect(up.body.result.outcome).toBe("EXECUTED");
    expect(fake.writes("n11")[0].body).toMatchObject({
      payload: { skus: [{ stockCode: "SKU-1", salePrice: 105, listPrice: 121, currencyType: "TL" }] },
    });
    expect((await productByBarcode(agent, product(1).barcode)).channels.n11.price).toBe(105);
    expect(fake.trendyol.products[0].price).toBe(101); // other channels keep their own price

    const drop = await agent.put(`/api/products/${p1.id}/price`).send({ marketplace: "trendyol", price: 20 });
    expect(drop.body.result.outcome).toBe("PENDING");
    expect(fake.writes("trendyol")).toEqual([]);
  });

  it("validates input and keeps tenants apart", async () => {
    const owner = await t.signUp();
    const accounts = await connectAll(owner);
    await owner.post("/api/sync").send({ scope: "products" });
    const p1 = await productByBarcode(owner, product(1).barcode);

    expect((await owner.put(`/api/products/${p1.id}/stock`).send({ stock: -1 })).status).toBe(400);
    expect((await owner.put(`/api/products/${p1.id}/stock`).send({ stock: 1.5 })).status).toBe(400);
    expect((await owner.put(`/api/products/${p1.id}/price`).send({ marketplace: "amazon", price: 10 })).status).toBe(
      400,
    );
    expect((await owner.put(`/api/products/${p1.id}/price`).send({ marketplace: "n11", price: 0 })).status).toBe(400);
    expect((await owner.put("/api/products/not-a-uuid/stock").send({ stock: 1 })).status).toBe(404);
    expect((await owner.post("/api/sync").send({ scope: "everything" })).status).toBe(400);
    expect(
      (await owner.post(`/api/marketplace-accounts/${accounts.n11}/sync`).send({ scope: "everything" })).status,
    ).toBe(400);
    expect((await owner.post("/api/marketplace-accounts/not-a-uuid/sync").send({})).status).toBe(404);

    const other = await t.signUp("other@example.com");
    expect((await other.get("/api/products")).body.products).toEqual([]);
    expect((await other.get("/api/orders")).body.orders).toEqual([]);
    expect((await other.put(`/api/products/${p1.id}/stock`).send({ stock: 1 })).status).toBe(404);
    expect((await other.put(`/api/products/${p1.id}/price`).send({ marketplace: "n11", price: 50 })).status).toBe(404);
    expect((await other.post(`/api/marketplace-accounts/${accounts.n11}/sync`).send({})).status).toBe(404);
    expect((await other.post("/api/sync").send({})).body.summaries).toEqual([]);
  });

  it("refuses to sync an account whose connection is not tested or failed", async () => {
    const agent = await t.signUp();
    const created = await agent
      .post("/api/marketplace-accounts")
      .send({ marketplace: "n11", config: { ...FAKE_CREDENTIALS.n11 } });
    const res = await agent.post(`/api/marketplace-accounts/${created.body.account.id}/sync`).send({});
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("NOT_CONNECTED");

    // Every platform has an adapter since ADR 0022: an ikas store the test cannot reach stays unsynced.
    const ikas = await agent.post("/api/marketplace-accounts").send({
      marketplace: "ikas",
      config: { storeDomain: "magaza", apiClientId: "id", apiClientSecret: "s" },
    });
    const tested = await agent.post(`/api/marketplace-accounts/${ikas.body.account.id}/test`);
    expect(tested.status).toBe(502);
    const ikasSync = await agent.post(`/api/marketplace-accounts/${ikas.body.account.id}/sync`).send({});
    expect(ikasSync.body.error.code).toBe("NOT_CONNECTED");
    expect((await agent.post("/api/sync").send({})).body.summaries).toEqual([]);
  });

  it("reports a failing marketplace without stopping the others", async () => {
    const agent = await t.signUp();
    const ids = await connectAll(agent);
    fake.failures.n11 = 401;
    const res = await agent.post("/api/sync").send({});
    const n11 = res.body.summaries.find((s: { marketplace: string }) => s.marketplace === "n11");
    expect(n11.error).toMatch(/401/);
    const ty = res.body.summaries.find((s: { marketplace: string }) => s.marketplace === "trendyol");
    expect(ty.error).toBeUndefined();
    const [row] = await t.db.select().from(marketplaceAccounts).where(eq(marketplaceAccounts.id, ids.n11));
    expect(row.lastSyncError).toMatch(/401/);
    expect(row.lastProductSyncAt).toBeNull();

    // A later successful sync clears the error.
    delete fake.failures.n11;
    await agent.post(`/api/marketplace-accounts/${ids.n11}/sync`).send({});
    const [after] = await t.db.select().from(marketplaceAccounts).where(eq(marketplaceAccounts.id, ids.n11));
    expect(after.lastSyncError).toBeNull();
    expect(after.lastProductSyncAt).toBeInstanceOf(Date);
  });

  it("price changes report products that are not listed or channels that are not connected", async () => {
    const agent = await t.signUp();
    await connect(agent, "trendyol");
    await agent.post("/api/sync").send({ scope: "products" });
    const p2 = await productByBarcode(agent, product(2).barcode);
    const notListed = await agent.put(`/api/products/${p2.id}/price`).send({ marketplace: "n11", price: 50 });
    expect(notListed.status).toBe(400);
    expect(notListed.body.error.code).toBe("NOT_LISTED");

    // Disconnect Trendyol by breaking its stored status, then try a price change there.
    await t.db.update(marketplaceAccounts).set({ status: "DISCONNECTED" });
    const resolve = createAccountAdapterResolver(t.db, createMarketplaceRegistry({ fetch: fake.fetch }));
    const [{ tenantId }] = await t.db.select({ tenantId: marketplaceAccounts.tenantId }).from(marketplaceAccounts);
    const out = await setChannelPrice(t.db, { tenantId, userId: null }, p2.id, "trendyol", 50, resolve);
    expect(out).toEqual({ ok: false, reason: "NOT_CONNECTED" });
  });
});

describe("catalog sync edge cases", () => {
  it("keeps variants that share a stock code as separate products", async () => {
    fake.trendyol.products.push(product(5, { sku: "SKU-1" })); // another size of product 1
    const agent = await t.signUp();
    await connect(agent, "trendyol");
    await agent.post("/api/sync").send({ scope: "products" });
    const p1 = await productByBarcode(agent, product(1).barcode);
    const p5 = await productByBarcode(agent, product(5).barcode);
    expect(p5.id).not.toBe(p1.id);
    expect(p1.channels.trendyol.stock).toBe(10);
    expect(p5.channels.trendyol.stock).toBe(50);
  });

  it("links a Hepsiburada listing whose stock code is another product's barcode", async () => {
    fake.hepsiburada.products = [product(9, { sku: product(1).barcode })];
    const agent = await t.signUp();
    await connect(agent, "trendyol");
    await connect(agent, "hepsiburada");
    const res = await agent.post("/api/sync").send({ scope: "products" });
    expect(res.body.summaries.every((s: { error?: string }) => !s.error)).toBe(true);
    const p1 = await productByBarcode(agent, product(1).barcode);
    expect(p1.channels.hepsiburada).toMatchObject({ stock: 90 });
    expect((await agent.get("/api/products")).body.products).toHaveLength(2);
  });

  it("gives stock back when an order is cancelled and pushes it", async () => {
    const agent = await t.signUp();
    await connect(agent, "trendyol");
    await connect(agent, "n11");
    await agent.post("/api/sync").send({});
    fake.trendyol.orders.push(order(9, { createdAt: Date.now() - 60_000, lines: [line(1, 3)] }));
    await agent.post("/api/sync").send({});
    expect((await productByBarcode(agent, product(1).barcode)).totalStock).toBe(7);

    fake.trendyol.orders.find((o) => o.number === "ORD-9")!.status = "Cancelled";
    await agent.post("/api/sync").send({});
    expect((await productByBarcode(agent, product(1).barcode)).totalStock).toBe(10);
    expect(fake.n11.products[0].stock).toBe(10);
    // Another sync doesn't give it back twice.
    await agent.post("/api/sync").send({});
    expect((await productByBarcode(agent, product(1).barcode)).totalStock).toBe(10);
  });

  it("does not give stock back for a cancelled order that never took any (first sync)", async () => {
    const agent = await t.signUp();
    await connect(agent, "trendyol");
    await agent.post("/api/sync").send({});
    fake.trendyol.orders[0].status = "Cancelled";
    await agent.post("/api/sync").send({});
    expect((await productByBarcode(agent, product(1).barcode)).totalStock).toBe(10);
  });

  it("retries a stock push that failed on an earlier sync", async () => {
    const agent = await t.signUp();
    const ids = { trendyol: await connect(agent, "trendyol"), n11: await connect(agent, "n11") };
    await agent.post("/api/sync").send({});
    fake.trendyol.orders.push(order(9, { createdAt: Date.now() - 60_000, lines: [line(1, 3)] }));
    fake.failures.n11 = 500;
    const first = await agent.post(`/api/marketplace-accounts/${ids.trendyol}/sync`).send({ scope: "orders" });
    expect(first.body.summary.stockPush.find((p: { marketplace: string }) => p.marketplace === "n11").outcome).toBe(
      "FAILED",
    );
    expect(fake.n11.products[0].stock).toBe(10);

    delete fake.failures.n11;
    const retry = await agent.post(`/api/marketplace-accounts/${ids.trendyol}/sync`).send({ scope: "orders" });
    expect(retry.body.summary.orders.created).toBe(0);
    expect(fake.n11.products[0].stock).toBe(7);
  });

  it("starts over when an account's credentials change", async () => {
    const agent = await t.signUp();
    const id = await connect(agent, "trendyol");
    await agent.post("/api/sync").send({});
    const renamed = await agent.put(`/api/marketplace-accounts/${id}`).send({ config: { storeName: "Mağazam" } });
    expect(renamed.body.account.status).toBe("CONNECTED");

    const moved = await agent.put(`/api/marketplace-accounts/${id}`).send({ config: { supplierId: "999" } });
    expect(moved.body.account.status).toBe("DISCONNECTED");
    const [row] = await t.db.select().from(marketplaceAccounts).where(eq(marketplaceAccounts.id, id));
    expect(row.lastOrderSyncAt).toBeNull();
  });

  it("keeps Hepsiburada prices read-only until its endpoints are verified", async () => {
    const agent = await t.signUp();
    await connect(agent, "hepsiburada");
    await agent.post("/api/sync").send({ scope: "products" });
    // Hepsiburada listings carry no barcode, so the stock code stands in for it.
    const p1 = await productByBarcode(agent, product(1).sku);
    const res = await agent.put(`/api/products/${p1.id}/price`).send({ marketplace: "hepsiburada", price: 90 });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("NOT_SUPPORTED");
    expect(fake.writes("hepsiburada")).toEqual([]);
  });
});

describe("scheduled sync", () => {
  it("syncs every connected account of every tenant from the worker job", async () => {
    const a = await t.signUp();
    await connect(a, "trendyol");
    const b = await t.signUp("b@example.com");
    await connect(b, "n11");
    const resolve = createAccountAdapterResolver(t.db, createMarketplaceRegistry({ fetch: fake.fetch }));
    const logs: string[] = [];
    const job = createSyncMarketplacesJob(t.db, resolve);
    expect(job.cron).toBe("*/15 * * * *");
    await job.handler({}, { log: (m) => logs.push(m) });
    expect(logs).toHaveLength(2);
    expect((await a.get("/api/products")).body.products).toHaveLength(2);
    expect((await b.get("/api/products")).body.products).toHaveLength(2);

    fake.failures.trendyol = 503;
    const summaries = await syncAllAccounts(t.db, resolve);
    expect(summaries.find((s) => s.marketplace === "trendyol")?.error).toMatch(/503/);
    await job.handler({}, { log: (m) => logs.push(m) });
    expect(logs.some((l) => l.includes("sync failed"))).toBe(true);
  });

  it("the resolver refuses accounts that do not exist", async () => {
    const resolve = createAccountAdapterResolver(t.db, createMarketplaceRegistry({ fetch: fake.fetch }));
    await expect(
      resolve({ tenantId: "00000000-0000-0000-0000-000000000000", accountId: null, marketplace: "n11" }),
    ).rejects.toBeInstanceOf(AccountNotFoundError);
  });
});

describe("externalIdToNumber", () => {
  it("keeps numeric ids and hashes others to a stable safe integer", () => {
    expect(externalIdToNumber("123456")).toBe(123456);
    const h = externalIdToNumber("ORD-1");
    expect(h).toBe(externalIdToNumber("ORD-1"));
    expect(Number.isSafeInteger(h)).toBe(true);
    expect(h).not.toBe(externalIdToNumber("ORD-2"));
  });
});
