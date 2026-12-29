import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { marketplaceAccounts, marketplaceQuestions, orderLines, orders, products } from "./db/schema";
import { createMarketplaceRegistry } from "./integrations/adapters";
import {
  createFakeMarketplaces,
  FAKE_CREDENTIALS,
  product,
  question,
  type FakeMarketplaces,
} from "./integrations/testing/fakeMarketplaces";
import type { AiClient } from "./services/ai";
import { createAccountAdapterResolver } from "./services/accountAdapters";
import { draftAnswer, ruleBasedDraft, syncQuestions, type QuestionView } from "./services/questions";
import { computeSuggestions } from "./services/suggestions";
import { createTestApp } from "./testApp";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 }); // each test boots an embedded Postgres

const KEY = randomBytes(32).toString("base64");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

let savedKey: string | undefined;
let fake: FakeMarketplaces;

const recentQuestion = (i: number, ageMs: number, overrides: Parameters<typeof question>[1] = {}) =>
  question(i, { createdAt: Date.now() - ageMs, ...overrides });

const seed = () =>
  createFakeMarketplaces({
    trendyol: {
      products: [product(1), product(2)],
      questions: [
        recentQuestion(1, 3 * HOUR, { text: "Bu ürün stokta var mı?" }),
        recentQuestion(2, 5 * HOUR, { status: "ANSWERED", answer: "Evet, mevcut." }),
      ],
    },
    n11: {
      products: [product(1)],
      questions: [question(3, { status: "OPEN", text: "Kargo ne zaman çıkar?" })],
    },
    hepsiburada: { products: [product(1)] },
  });

function mockClient(text: string | Error) {
  const generateContent = vi.fn(async (_args: unknown) => {
    if (text instanceof Error) throw text;
    return { text };
  });
  const client: AiClient = { models: { generateContent } };
  return { client, generateContent };
}

async function setup(ai?: AiClient | null) {
  const t = await createTestApp({
    marketplaceFetch: fake.fetch,
    ai: ai === undefined ? undefined : { getClient: () => ai },
  });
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

let close: (() => Promise<void>) | undefined;

beforeEach(() => {
  savedKey = process.env.CREDENTIALS_ENCRYPTION_KEY;
  process.env.CREDENTIALS_ENCRYPTION_KEY = KEY;
  fake = seed();
});

afterEach(async () => {
  if (savedKey === undefined) delete process.env.CREDENTIALS_ENCRYPTION_KEY;
  else process.env.CREDENTIALS_ENCRYPTION_KEY = savedKey;
  await close?.();
  close = undefined;
});

const questionsOf = async (agent: Awaited<ReturnType<typeof setup>>["agent"], status?: string) =>
  (await agent.get(`/api/questions${status ? `?status=${status}` : ""}`)).body.questions as QuestionView[];

describe("customer questions", () => {
  it("reads Trendyol and n11 questions during sync and links them to our products", async () => {
    const { t, agent, connect } = await setup(null);
    close = t.close;
    await connect("trendyol");
    await connect("n11");
    await connect("hepsiburada");
    const sync = await agent.post("/api/sync").send({});
    const byMarket = Object.fromEntries(
      sync.body.summaries.map((s: { marketplace: string }) => [s.marketplace, s]),
    ) as Record<string, { questions: { fetched: number; skipped?: string }; questionsError?: string }>;
    expect(byMarket.trendyol.questions).toEqual({ fetched: 2 });
    expect(byMarket.n11.questions).toEqual({ fetched: 1 });
    expect(byMarket.hepsiburada.questions).toEqual({ fetched: 0, skipped: "NOT_SUPPORTED" });

    const waiting = await questionsOf(agent, "WAITING");
    expect(waiting.map((q) => [q.marketplace, q.text]).sort()).toEqual([
      ["n11", "Kargo ne zaman çıkar?"],
      ["trendyol", "Bu ürün stokta var mı?"],
    ]);
    for (const q of waiting) {
      expect(q.product).toMatchObject({ name: "Ürün 1", barcode: product(1).barcode, availableStock: 10 });
    }
    expect((await questionsOf(agent, "ANSWERED"))[0]).toMatchObject({ answer: "Evet, mevcut." });
    expect((await agent.get("/api/questions?status=nope")).status).toBe(400);
  });

  it("keeps catalog sync working when the question read fails", async () => {
    const { t, agent, connect } = await setup(null);
    close = t.close;
    await connect("n11");
    fake.n11SoapFailure = "Servis geçici olarak kullanılamıyor";
    const sync = await agent.post("/api/sync").send({});
    const [summary] = sync.body.summaries;
    expect(summary.error).toBeUndefined();
    expect(summary.products.upserted ?? summary.products).toBeTruthy();
    expect(summary.questionsError).toMatch(/kullanılamıyor/);
  });

  it("lists n11 questions at most once a minute, alternating waiting and answered ones", async () => {
    const { t, agent, connect } = await setup(null);
    close = t.close;
    const id = await connect("n11");
    const [account] = await t.db.select().from(marketplaceAccounts).where(eq(marketplaceAccounts.id, id));
    const target = { id, tenantId: account.tenantId, marketplace: "n11" as const };
    const resolve = createAccountAdapterResolver(t.db, createMarketplaceRegistry({ fetch: fake.fetch }));
    const adapter = await resolve({ tenantId: account.tenantId, accountId: id, marketplace: "n11" });
    const start = new Date(Date.UTC(2026, 11, 18, 10));
    expect(await syncQuestions(t.db, target, adapter, start)).toEqual({ fetched: 1 });
    expect(await syncQuestions(t.db, target, adapter, new Date(start.getTime() + 30_000))).toEqual({
      fetched: 0,
      skipped: "RATE_LIMITED",
    });
    // Answered on n11's own panel in the meantime: the next turn reads answered questions.
    Object.assign(fake.n11.questions[0], { status: "CLOSED", answer: "Bugün kargoda." });
    expect(await syncQuestions(t.db, target, adapter, new Date(start.getTime() + 61_000))).toEqual({ fetched: 1 });
    const [q] = await questionsOf(agent);
    expect(q).toMatchObject({ status: "ANSWERED", answer: "Bugün kargoda." });
    expect(fake.requests.filter((r) => r.url.pathname === "/ws/productService/")).toHaveLength(2);
  });

  it("queues an answer for approval and sends it to Trendyol only after it is approved", async () => {
    const { t, agent, connect } = await setup(null);
    close = t.close;
    await connect("trendyol");
    await agent.post("/api/sync").send({});
    const [q] = await questionsOf(agent, "WAITING");

    const tooShort = await agent.post(`/api/questions/${q.id}/answer`).send({ answer: "Var." });
    expect(tooShort.status).toBe(400);
    expect(tooShort.body.error.code).toBe("LENGTH");

    const queued = await agent
      .post(`/api/questions/${q.id}/answer`)
      .send({ answer: "Merhaba, ürünümüz stokta mevcuttur." });
    expect(queued.status).toBe(202);
    expect(queued.body.outcome).toBe("PENDING");
    expect(fake.writes("trendyol")).toHaveLength(0);
    const again = await agent.post(`/api/questions/${q.id}/answer`).send({ answer: "Merhaba, ikinci kez yazıyorum." });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("ALREADY_QUEUED");
    expect((await questionsOf(agent, "WAITING"))[0].pendingActionId).toBe(queued.body.action.id);

    const approved = await agent.post(`/api/pending-actions/${queued.body.action.id}/approve`);
    expect(approved.status).toBe(200);
    expect(approved.body.action.status).toBe("EXECUTED");
    expect(fake.writes("trendyol")).toHaveLength(1);
    expect(fake.writes("trendyol")[0].body).toEqual({ text: "Merhaba, ürünümüz stokta mevcuttur." });
    const answered = (await questionsOf(agent)).find((x) => x.id === q.id)!;
    expect(answered).toMatchObject({ status: "ANSWERED", answer: "Merhaba, ürünümüz stokta mevcuttur." });

    // Trendyol still moderates the answer; a later read must not reopen the question.
    await agent.post("/api/sync").send({});
    expect((await questionsOf(agent)).find((x) => x.id === q.id)!.status).toBe("ANSWERED");
    const closed = await agent.post(`/api/questions/${q.id}/answer`).send({ answer: "Merhaba, tekrar deniyorum." });
    expect(closed.status).toBe(409);
    expect(closed.body.error.code).toBe("NOT_WAITING");
  });

  it("allows a new answer after the queued one was rejected, and hides other tenants' questions", async () => {
    const { t, agent, connect } = await setup(null);
    close = t.close;
    await connect("trendyol");
    await agent.post("/api/sync").send({});
    const [q] = await questionsOf(agent, "WAITING");
    const first = await agent.post(`/api/questions/${q.id}/answer`).send({ answer: "Merhaba, stokta mevcuttur." });
    await agent.post(`/api/pending-actions/${first.body.action.id}/reject`);
    const second = await agent.post(`/api/questions/${q.id}/answer`).send({ answer: "Merhaba, stokta mevcut." });
    expect(second.status).toBe(202);

    const other = await t.signUp("other@example.com");
    expect((await other.get("/api/questions")).body.questions).toEqual([]);
    expect(
      (await other.post(`/api/questions/${q.id}/answer`).send({ answer: "Merhaba, ben başkasıyım." })).status,
    ).toBe(404);
    expect((await other.post(`/api/questions/${q.id}/draft`)).status).toBe(404);
    expect((await agent.post("/api/questions/not-a-uuid/answer").send({ answer: "Merhaba dünya." })).status).toBe(404);
  });

  it("drafts with Gemini from real product data, and falls back to rules without a key or on error", async () => {
    const { client, generateContent } = mockClient("Merhaba, ürünümüz stokta, hemen sipariş verebilirsiniz.");
    const { t, agent, connect } = await setup(client);
    close = t.close;
    await connect("trendyol");
    await agent.post("/api/sync").send({});
    const [q] = await questionsOf(agent, "WAITING");
    const res = await agent.post(`/api/questions/${q.id}/draft`);
    expect(res.body).toEqual({
      success: true,
      answer: "Merhaba, ürünümüz stokta, hemen sipariş verebilirsiniz.",
      source: "gemini",
    });
    const call = generateContent.mock.calls[0][0] as { contents: string; config: { systemInstruction: string } };
    expect(call.contents).toContain('"kullanilabilirStok":10');
    expect(call.contents).toContain("Bu ürün stokta var mı?");
    expect(call.config.systemInstruction).toMatch(/uydurma/);
    // Nothing was sent to the marketplace by drafting.
    expect(fake.writes("trendyol")).toHaveLength(0);

    const failing = mockClient(new Error("quota"));
    const fallback = await draftAnswer(null, q);
    expect(fallback.source).toBe("rules");
    const { t: t2, agent: agent2, connect: connect2 } = await setup(failing.client);
    await connect2("trendyol");
    await agent2.post("/api/sync").send({});
    const [q2] = await questionsOf(agent2, "WAITING");
    const res2 = await agent2.post(`/api/questions/${q2.id}/draft`);
    expect(res2.body.source).toBe("rules");
    expect(res2.body.answer).toMatch(/stokta mevcuttur/);
    await t2.close();
  });
});

describe("rule-based reply drafts", () => {
  const view = (text: string, availableStock: number | null): QuestionView => ({
    id: "q",
    accountId: "a",
    marketplace: "trendyol",
    externalId: "1",
    text,
    customerName: null,
    status: "WAITING",
    answer: null,
    askedAt: 0,
    answeredAt: null,
    pendingActionId: null,
    product: { id: null, name: "Ürün", sku: null, barcode: null, availableStock, channelPrice: null },
  });

  it("answers from the real stock and never promises what the data lacks", () => {
    expect(ruleBasedDraft(view("Stokta var mı?", 4))).toMatch(/stokta mevcuttur/);
    expect(ruleBasedDraft(view("Stokta var mı?", 0))).toMatch(/stokta bulunmuyor/);
    expect(ruleBasedDraft(view("Stokta var mı?", null))).toMatch(/kontrol edip/);
    expect(ruleBasedDraft(view("Kargo kaç günde gelir?", 1))).toMatch(/takip bilgisi/);
    expect(ruleBasedDraft(view("Bedeni dar mı kalıyor?", 1))).toMatch(/beden/);
    expect(ruleBasedDraft(view("Orijinal mi, faturalı mı?", 1))).toMatch(/Garanti ve fatura/);
    expect(ruleBasedDraft(view("İade edebilir miyim?", 1))).toMatch(/İade ve değişim/);
    const generic = ruleBasedDraft(view("Rengi fotoğraftaki gibi mi?", 1));
    expect(generic).toMatch(/en kısa sürede/);
    expect(generic.length).toBeGreaterThanOrEqual(10);
    expect(generic).not.toMatch(/\d+ (gün|saat)/);
  });
});

describe("suggestions", () => {
  it("are computed from the store's own data and work without an AI key", async () => {
    const { t, agent, connect } = await setup(null);
    close = t.close;
    await connect("trendyol");
    await connect("n11");
    await agent.post("/api/sync").send({});
    const [account] = await t.db.select().from(marketplaceAccounts);
    const tenantId = account.tenantId;

    // Product 1 sells 7 a day with 10 in stock; product 2 runs out; an old order is not picked.
    const [p1] = await t.db
      .select()
      .from(products)
      .where(and(eq(products.tenantId, tenantId), eq(products.barcode, product(1).barcode)));
    await t.db
      .update(products)
      .set({ totalStock: 0 })
      .where(and(eq(products.tenantId, tenantId), eq(products.barcode, product(2).barcode)));
    const [late] = await t.db
      .insert(orders)
      .values({
        tenantId,
        marketplace: "trendyol",
        externalId: 99,
        orderNumber: "LATE-1",
        packageStatus: "Created",
        orderDate: new Date(Date.now() - 2 * DAY),
      })
      .returning();
    await t.db.insert(orderLines).values({
      tenantId,
      orderId: late.id,
      productName: p1.name,
      barcode: p1.barcode,
      quantity: 49,
      price: "100",
    });
    await t.db
      .update(marketplaceQuestions)
      .set({ askedAt: new Date(Date.now() - 3 * DAY) })
      .where(eq(marketplaceQuestions.tenantId, tenantId));

    const res = await agent.get("/api/ai/suggestions");
    expect(res.status).toBe(200);
    expect(res.body.source).toBe("rules");
    const kinds = res.body.suggestions.map((s: { kind: string }) => s.kind);
    expect(kinds).toEqual(expect.arrayContaining(["LATE_ORDERS", "OUT_OF_STOCK", "LOW_COVER", "WAITING_QUESTIONS"]));
    const bySeverity = res.body.suggestions.map((s: { severity: string }) => s.severity);
    expect(bySeverity).toEqual(
      [...bySeverity].sort((a, b) => ["high", "medium", "low"].indexOf(a) - ["high", "medium", "low"].indexOf(b)),
    );
    const lowCover = res.body.suggestions.find((s: { kind: string }) => s.kind === "LOW_COVER");
    expect(lowCover.items[0]).toBe("Ürün 1: yaklaşık 1 gün");
    const questions = res.body.suggestions.find((s: { kind: string }) => s.kind === "WAITING_QUESTIONS");
    expect(questions).toMatchObject({ severity: "high", target: "questions" });
    const other = await t.signUp("other@example.com");
    expect((await other.get("/api/ai/suggestions")).body.suggestions).toEqual([]);
  });

  it("flags price gaps, pending approvals, stale stores and sync errors", async () => {
    const { t, agent, connect } = await setup(null);
    close = t.close;
    await connect("trendyol");
    await connect("n11");
    await agent.post("/api/sync").send({});
    const [account] = await t.db.select().from(marketplaceAccounts);
    await agent
      .post("/api/questions/" + (await questionsOf(agent, "WAITING"))[0].id + "/answer")
      .send({ answer: "Merhaba, stokta mevcuttur." });
    const tenantId = account.tenantId;
    await t.db
      .update(marketplaceAccounts)
      .set({ lastSyncError: "401 yetkisiz" })
      .where(eq(marketplaceAccounts.id, account.id));
    await t.db
      .update(marketplaceAccounts)
      .set({ lastOrderSyncAt: new Date(Date.now() - 7 * HOUR) })
      .where(and(eq(marketplaceAccounts.tenantId, tenantId), eq(marketplaceAccounts.marketplace, "n11")));
    const { productChannelListings } = await import("./db/schema");
    await t.db
      .update(productChannelListings)
      .set({ price: "150" })
      .where(and(eq(productChannelListings.tenantId, tenantId), eq(productChannelListings.marketplace, "n11")));

    const kinds = (await computeSuggestions(t.db, tenantId)).map((s) => s.kind);
    expect(kinds).toEqual(expect.arrayContaining(["SYNC_ERROR", "STALE_SYNC", "PENDING_APPROVALS", "PRICE_GAP"]));
  });

  it("adds a Gemini summary only when asked, and feeds the copilot the same facts", async () => {
    const { client, generateContent } = mockClient("1. Siparişleri hazırlayın.");
    const { t, agent, connect } = await setup(client);
    close = t.close;
    await connect("trendyol");
    await agent.post("/api/sync").send({});
    expect((await agent.get("/api/ai/suggestions")).body.summary).toBeNull();
    expect(generateContent).not.toHaveBeenCalled();
    const res = await agent.get("/api/ai/suggestions?summary=1");
    expect(res.body).toMatchObject({ summary: "1. Siparişleri hazırlayın.", source: "gemini" });

    await agent.post("/api/ai/copilot").send({ prompt: "Bugün ne yapmalıyım?" });
    const copilot = generateContent.mock.calls.at(-1)![0] as { contents: string };
    expect(copilot.contents).toContain("müşteri sorusu yanıt bekliyor");

    generateContent.mockRejectedValueOnce(new Error("quota"));
    const failed = await agent.get("/api/ai/suggestions?summary=1");
    expect(failed.body).toMatchObject({ summary: null, source: "rules" });
  });
});
