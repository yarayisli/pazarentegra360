import { describe, expect, it } from "vitest";
import { createMarketplaceRegistry } from "./adapters";
import { AdapterConfigError } from "./common";
import { runAdapterContractTests } from "./contract";
import { describeMarketplaceError } from "./describeError";
import { createHepsiburadaAdapter, HB_LISTING_SIT_URL, mapHepsiburadaStatus } from "./hepsiburada/adapter";
import { MarketplaceHttpError, MarketplaceTimeoutError } from "./http";
import {
  createN11Adapter,
  mapN11Status,
  n11Date,
  N11SoapError,
  N11TaskRejectedError,
  parseN11Date,
} from "./n11/adapter";
import { decodeXml, escapeXml, soapEnvelope, stripPrefixes, xmlBlocks, xmlText } from "./n11/soap";
import {
  createFakeMarketplaces,
  FAKE_CREDENTIALS,
  fakeClock,
  fakeLineId,
  order,
  product,
  question,
  type FakeMarketplaces,
} from "./testing/fakeMarketplaces";
import {
  createTrendyolAdapter,
  mapTrendyolStatus,
  TRENDYOL_SETTLEMENT_WINDOW_MS,
  TRENDYOL_STAGE_URL,
} from "./trendyol/adapter";
import { NotSupportedError, UnknownMarketplaceError } from "./types";

const seeded = () =>
  createFakeMarketplaces({
    trendyol: {
      products: [product(1), product(2), product(3)],
      orders: [order(1), order(2, { status: "Picking" })],
      questions: [question(1), question(2, { status: "ANSWERED", answer: "Aynı gün kargoya veriyoruz." })],
    },
    n11: {
      products: [product(1), product(2), product(3)],
      orders: [order(1), order(2, { status: "Shipped" })],
      questions: [question(1, { status: "OPEN" }), question(2, { status: "CLOSED", answer: "Evet, orijinaldir." })],
    },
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

  it("accepts only Picking and Invoiced package updates, with the package lines", async () => {
    const a = trendyol();
    await expect(a.updateOrderStatus({ externalId: "1001", status: "Shipped" }, { dryRun: false })).rejects.toThrow(
      /Hazırlanıyor/,
    );
    await expect(a.updateOrderStatus({ externalId: "1001", status: "Picking" }, { dryRun: false })).rejects.toThrow(
      /satırları zorunlu/,
    );
  });

  it("lists customer questions of the last two weeks with the seller id as supplierId", async () => {
    const fake = seeded();
    const page = await trendyol(fake).fetchQuestions();
    const req = fake.requests.at(-1)!;
    expect(req.url.pathname).toBe("/integration/qna/sellers/111111/questions/filter");
    expect(req.url.searchParams.get("supplierId")).toBe("111111");
    const span = Number(req.url.searchParams.get("endDate")) - Number(req.url.searchParams.get("startDate"));
    expect(span).toBeLessThanOrEqual(14 * 24 * 60 * 60 * 1000);
    expect(page.items).toEqual([
      expect.objectContaining({
        externalId: "5001",
        status: "WAITING",
        productName: "Ürün 1",
        customerName: "Ayşe Y.",
      }),
      expect.objectContaining({ externalId: "5002", status: "ANSWERED", answer: "Aynı gün kargoya veriyoruz." }),
    ]);
  });

  it("hides the customer name unless they chose to show it, and treats expired questions as closed", async () => {
    const fake = createFakeMarketplaces({
      trendyol: { questions: [question(1, { showUserName: false }), question(2, { status: "UNANSWERED" })] },
    });
    const [hidden, expired] = (await trendyol(fake).fetchQuestions()).items;
    expect(hidden.customerName).toBeUndefined();
    expect(expired.status).toBe("CLOSED");
  });

  it("answers a waiting question with a 10–2000 character text", async () => {
    const fake = seeded();
    const a = trendyol(fake);
    const res = await a.answerQuestion({ externalId: "5001", answer: "  Siparişler aynı gün kargoda.  " });
    expect(res).toEqual({ dryRun: false, applied: true, references: ["14001"] });
    const write = fake.writes("trendyol").at(-1)!;
    expect(write.url.pathname).toBe("/integration/qna/sellers/111111/questions/5001/answers");
    expect(write.body).toEqual({ text: "Siparişler aynı gün kargoda." });
    await expect(a.answerQuestion({ externalId: "5001", answer: "kısa" })).rejects.toThrow(/10–2000/);
    expect(fake.writes("trendyol")).toHaveLength(1);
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

describe("n11 product questions (SOAP)", () => {
  it("lists open questions with credentials in the envelope, never in headers", async () => {
    const fake = seeded();
    const page = await n11(fake).fetchQuestions();
    const req = fake.requests.at(-1)!;
    expect(req.url.href).toBe("https://api.n11.com/ws/productService/");
    expect(req.headers["Content-Type"]).toBe("text/xml; charset=utf-8");
    expect(req.headers.appkey).toBeUndefined();
    const xml = stripPrefixes(String(req.body));
    expect(xmlText(xml, "status")).toBe("OPEN");
    expect(xmlText(xml, "startDate")).toBe("04/12/2026");
    expect(xmlText(xml, "endDate")).toBe("18/12/2026");
    expect(page.items).toEqual([
      expect.objectContaining({ externalId: "5001", status: "WAITING", productExternalId: "1", productName: "Ürün 1" }),
    ]);
    expect(page.nextCursor).toBeUndefined();
  });

  it("lists answered questions when asked for ANSWERED", async () => {
    const page = await n11().fetchQuestions({ status: "ANSWERED" });
    expect(page.items).toEqual([
      expect.objectContaining({ externalId: "5002", status: "ANSWERED", answer: "Evet, orijinaldir." }),
    ]);
  });

  it("saves an answer once, escaping XML, and reports n11's failure message", async () => {
    const fake = seeded();
    const a = n11(fake);
    await a.answerQuestion({ externalId: "5001", answer: "Evet <orijinal> & faturalı" });
    expect(fake.n11.questions[0]).toMatchObject({ status: "CLOSED", answer: "Evet <orijinal> & faturalı" });
    expect(String(fake.requests.at(-1)!.body)).toContain("Evet &lt;orijinal&gt; &amp; faturalı");
    const again = a.answerQuestion({ externalId: "5001", answer: "Tekrar" });
    await expect(again).rejects.toBeInstanceOf(N11SoapError);
    await expect(a.answerQuestion({ externalId: "5001", answer: "Tekrar" })).rejects.toThrow(/daha önce cevaplanmış/);
  });

  it("rejects an empty or too long answer before calling n11", async () => {
    const fake = seeded();
    await expect(n11(fake).answerQuestion({ externalId: "5001", answer: "   " })).rejects.toThrow(/1–2048/);
    await expect(n11(fake).answerQuestion({ externalId: "5001", answer: "a".repeat(2049) })).rejects.toThrow(/1–2048/);
    expect(fake.requests).toHaveLength(0);
  });

  it("turns a failure result into N11SoapError", async () => {
    const fake = seeded();
    fake.n11SoapFailure = "Ürün soruları dakikada 1 kez listelenebilir";
    await expect(n11(fake).fetchQuestions()).rejects.toThrow(/dakikada 1 kez/);
  });

  it("formats dates as DD/MM/YYYY in Turkish time", () => {
    expect(n11Date(Date.UTC(2026, 11, 31, 22, 0))).toBe("01/01/2027");
    expect(n11Date(Date.UTC(2026, 0, 5, 12, 0))).toBe("05/01/2026");
  });

  it("builds and reads SOAP XML safely", () => {
    const env = soapEnvelope("SaveProductAnswerRequest", { auth: { appKey: "k" }, answer: `a"'<>&`, skip: undefined });
    expect(env).toContain("<sch:SaveProductAnswerRequest><auth><appKey>k</appKey></auth>");
    expect(env).toContain("<answer>a&quot;&apos;&lt;&gt;&amp;</answer>");
    expect(env).not.toContain("<skip>");
    expect(decodeXml("&#x41;&#66;&amp;lt;&bogus;&#99999999;")).toBe("AB&lt;&bogus;&#99999999;");
    expect(escapeXml("x")).toBe("x");
    const xml = stripPrefixes("<ns3:r><a>1</a><a>2</a><b>unterminated</ns3:r>");
    expect(xmlBlocks(xml, "a")).toEqual(["1", "2"]);
    expect(xmlBlocks(xml, "b")).toEqual([]);
    expect(xmlText(xml, "missing")).toBe("");
  });
});

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 18);
const sid = FAKE_CREDENTIALS.trendyol.supplierId;

describe("trendyol order operations", () => {
  it("reads line ids and notifies Picking then Invoiced for the whole package", async () => {
    const fake = seeded();
    const a = trendyol(fake);
    const [o] = (await a.fetchOrders()).items;
    expect(o.lines[0].lineId).toBe(String(fakeLineId("1001", 0)));
    const lines = o.lines.map((l) => ({ lineId: l.lineId!, quantity: l.quantity }));
    await a.updateOrderStatus({ externalId: o.externalId, status: "Picking", lines }, { dryRun: false });
    const [put] = fake.writes("trendyol");
    expect(put.method).toBe("PUT");
    expect(put.url.pathname).toBe(`/integration/order/sellers/${sid}/shipment-packages/1001`);
    expect(put.body).toEqual({
      lines: [{ lineId: fakeLineId("1001", 0), quantity: 1 }],
      params: {},
      status: "Picking",
    });
    await a.updateOrderStatus(
      { externalId: o.externalId, status: "Invoiced", invoiceNumber: "EME2026000000001", lines },
      { dryRun: false },
    );
    expect(fake.writes("trendyol")[1].body).toMatchObject({ params: { invoiceNumber: "EME2026000000001" } });
    expect(fake.trendyol.orders[0].status).toBe("Invoiced");
  });

  it("changes the cargo provider only to a documented code", async () => {
    const fake = seeded();
    const a = trendyol(fake);
    await expect(a.changeCargoProvider({ externalId: "1001", cargoProvider: "MNGMP" })).rejects.toThrow(/tanınmıyor/);
    expect(fake.writes("trendyol")).toHaveLength(0);
    await a.changeCargoProvider({ externalId: "1001", cargoProvider: "ARASMP" });
    const [put] = fake.writes("trendyol");
    expect(put.url.pathname).toBe(`/integration/order/sellers/${sid}/shipment-packages/1001/cargo-providers`);
    expect(put.body).toEqual({ cargoProvider: "ARASMP" });
  });

  it("sends an invoice link once and checks the invoice number format", async () => {
    const fake = seeded();
    const a = trendyol(fake);
    const invoice = { externalId: "1001", orderNumber: "ORD-1", url: "https://fatura.example/1001.pdf" };
    await expect(a.sendInvoiceLink({ ...invoice, url: "http://fatura.example/1.pdf" })).rejects.toThrow(/https/);
    await expect(a.sendInvoiceLink({ ...invoice, invoiceNumber: "ABC123" })).rejects.toThrow(/16 karakter/);
    await a.sendInvoiceLink({ ...invoice, invoiceNumber: "ABC2026000000001", invoiceDate: NOW });
    expect(fake.writes("trendyol")[0].body).toEqual({
      invoiceLink: invoice.url,
      shipmentPackageId: 1001,
      invoiceNumber: "ABC2026000000001",
      invoiceDateTime: NOW,
    });
    expect(fake.trendyol.invoiceLinks["1001"]).toBe(invoice.url);
    await expect(a.sendInvoiceLink(invoice)).rejects.toMatchObject({ status: 409 });
  });

  it("cancels package lines as unsupplied with the documented reason id", async () => {
    const fake = seeded();
    const a = trendyol(fake);
    await a.cancelOrderLines({
      externalId: "1001",
      lines: [{ lineId: String(fakeLineId("1001", 0)), quantity: 1 }],
      reason: "OUT_OF_STOCK",
    });
    const [put] = fake.writes("trendyol");
    expect(put.url.pathname).toBe(`/integration/order/sellers/${sid}/shipment-packages/1001/items/unsupplied`);
    expect(put.body).toEqual({ lines: [{ lineId: fakeLineId("1001", 0), quantity: 1 }], reasonId: 500 });
    expect(fake.trendyol.orders[0].status).toBe("Cancelled");
  });

  it("lists claims with one line per returned item and approves the waiting ones", async () => {
    const fake = createFakeMarketplaces({
      trendyol: {
        claims: [
          {
            id: "c-1",
            orderNumber: "ORD-1",
            status: "WaitingInAction",
            createdAt: NOW - DAY,
            reason: "Beden uymadı",
            items: [
              { id: "ci-1", barcode: "8690000000001", sku: "SKU-1", name: "Ürün 1" },
              { id: "ci-2", barcode: "8690000000001", sku: "SKU-1", name: "Ürün 1" },
            ],
          },
        ],
      },
    });
    const a = trendyol(fake);
    const { items } = await a.fetchClaims();
    expect(items).toEqual([
      expect.objectContaining({
        externalId: "c-1",
        orderNumber: "ORD-1",
        status: "WAITING",
        rawStatus: "WaitingInAction",
      }),
    ]);
    expect(items[0].lines.map((l) => [l.lineId, l.barcode, l.quantity])).toEqual([
      ["ci-1", "8690000000001", 1],
      ["ci-2", "8690000000001", 1],
    ]);
    await a.approveClaim({ externalId: "c-1", lineIds: ["ci-1", "ci-2"] });
    const [put] = fake.writes("trendyol");
    expect(put.url.pathname).toBe(`/integration/order/sellers/${sid}/claims/c-1/items/approve`);
    expect(put.body).toEqual({ claimLineItemIdList: ["ci-1", "ci-2"], params: {} });
    expect((await a.fetchClaims()).items[0].status).toBe("ACCEPTED");
  });

  it("reads settlements, then deduction invoices with cargo invoices itemized, within 15 days", async () => {
    const fake = createFakeMarketplaces({
      trendyol: {
        settlements: [
          {
            id: "s1",
            transactionType: "Sale",
            orderNumber: "ORD-1",
            barcode: "8690000000001",
            shipmentPackageId: 1001,
            debt: 0,
            credit: 200,
            commissionRate: 15,
            commissionAmount: 30,
            sellerRevenue: 170,
            transactionDate: NOW - DAY,
          },
        ],
        deductions: [
          { id: "INV-K1", transactionType: "Kargo Fatura", debt: 45, credit: 0, transactionDate: NOW - DAY },
          {
            id: "INV-P1",
            transactionType: "Platform Hizmet Bedeli",
            description: "Aralık",
            debt: 12,
            credit: 0,
            transactionDate: NOW - DAY,
          },
        ],
        cargoInvoices: {
          "INV-K1": [
            {
              parcelUniqueId: 77,
              orderNumber: "ORD-1",
              amount: 45,
              desi: 2,
              shipmentPackageType: "Gönderi Kargo Bedeli",
            },
          ],
        },
      },
    });
    const a = trendyol(fake);
    await expect(a.fetchSettlements({ from: NOW - TRENDYOL_SETTLEMENT_WINDOW_MS - 1, to: NOW })).rejects.toThrow(
      /15 günlük/,
    );
    const first = await a.fetchSettlements({ from: NOW - 10 * DAY, to: NOW });
    expect(first.items).toEqual([
      expect.objectContaining({
        externalId: "s1",
        kind: "SALE",
        orderNumber: "ORD-1",
        packageExternalId: "1001",
        amount: 200,
        commissionRate: 15,
        commissionAmount: 30,
        sellerRevenue: 170,
      }),
    ]);
    const req = fake.requests[0];
    expect(req.url.pathname).toBe(`/integration/finance/che/sellers/${sid}/settlements`);
    expect(req.url.searchParams.get("transactionTypes")).toContain("Sale");
    expect(first.nextCursor).toBe("d:0");
    const second = await a.fetchSettlements({ from: NOW - 10 * DAY, to: NOW, cursor: first.nextCursor });
    expect(second.nextCursor).toBeUndefined();
    expect(second.items.map((i) => [i.kind, i.type, i.orderNumber, i.amount])).toEqual([
      ["DEDUCTION", "Kargo Fatura", undefined, -45],
      ["CARGO", "Gönderi Kargo Bedeli", "ORD-1", -45],
      ["DEDUCTION", "Platform Hizmet Bedeli", undefined, -12],
    ]);
    expect(fake.requests[1].url.searchParams.get("transactionType")).toBe("DeductionInvoices");
    expect(fake.requests[2].url.pathname).toBe(`/integration/finance/che/sellers/${sid}/cargo-invoice/INV-K1/items`);
    expect(fake.writes("trendyol")).toHaveLength(0);
  });
});

describe("n11 order operations", () => {
  it("approves Created lines as Picking and reads line ids and the effective commission rate", async () => {
    const fake = createFakeMarketplaces({
      n11: {
        orders: [
          order(1, {
            lines: [
              {
                barcode: "8690000000001",
                sku: "SKU-1",
                name: "Ürün 1",
                quantity: 1,
                price: 101,
                commissionRate: 18,
                campaignCommissionRate: 3,
              },
            ],
          }),
        ],
      },
    });
    const a = n11(fake);
    const [o] = (await a.fetchOrders()).items;
    expect(o.lines[0]).toMatchObject({ lineId: String(fakeLineId("1001", 0)), commissionRate: 15 });
    await expect(a.updateOrderStatus({ externalId: "1001", status: "Invoiced", lines: [] })).rejects.toThrow(/Picking/);
    await a.updateOrderStatus({
      externalId: "1001",
      status: "Picking",
      lines: [{ lineId: o.lines[0].lineId!, quantity: 1 }],
    });
    const [put] = fake.writes("n11");
    expect(put.method).toBe("PUT");
    expect(put.url.pathname).toBe("/rest/order/v1/update");
    expect(put.body).toEqual({ lines: [{ lineId: fakeLineId("1001", 0) }], status: "Picking" });
    expect(fake.n11.orders[0].status).toBe("Picking");
    // A line that is no longer Created comes back as a failure.
    await expect(
      a.updateOrderStatus({
        externalId: "1001",
        status: "Picking",
        lines: [{ lineId: o.lines[0].lineId!, quantity: 1 }],
      }),
    ).rejects.toThrow(/reddedildi/);
  });

  it("sends the invoice link over the SellerInvoiceService SOAP endpoint", async () => {
    const fake = seeded();
    const a = n11(fake);
    await expect(
      a.sendInvoiceLink({ externalId: "1001", orderNumber: "ORD-1", url: "https://f.example/fatura" }),
    ).rejects.toThrow(/pdf/);
    await a.sendInvoiceLink({
      externalId: "1001",
      orderNumber: "ORD-1",
      url: "https://f.example/fatura.pdf",
    });
    const [post] = fake.writes("n11");
    expect(post.url.href).toBe("https://api.n11.com/ws/sellerInvoiceService/");
    expect(String(post.body)).toContain("<sch:SaveLinkSellerInvoiceRequest>");
    expect(String(post.body)).not.toContain("<invoiceNumber>");
    expect(post.headers.appkey).toBeUndefined();
    expect(fake.n11.invoiceLinks["ORD-1"]).toBe("https://f.example/fatura.pdf");
  });

  it("lists claims over ReturnService and approves a requested one", async () => {
    const fake = createFakeMarketplaces({
      n11: {
        claims: [
          {
            id: "71",
            orderNumber: "ORD-1",
            status: "REQUESTED",
            createdAt: Date.UTC(2026, 11, 16),
            reason: "Ürün hasarlı",
            items: [
              { id: "71", barcode: "", sku: "", name: "Ürün 1", productId: "1" },
              { id: "71", barcode: "", sku: "", name: "Ürün 1", productId: "1" },
            ],
          },
        ],
      },
    });
    const a = n11(fake);
    const { items } = await a.fetchClaims();
    expect(items).toEqual([
      expect.objectContaining({ externalId: "71", status: "WAITING", rawStatus: "REQUESTED", reason: "Ürün hasarlı" }),
    ]);
    expect(items[0].lines).toEqual([expect.objectContaining({ lineId: "71", productExternalId: "1", quantity: 2 })]);
    expect(items[0].createdAt).toBe(Date.UTC(2026, 11, 16));
    expect(fake.writes("n11")).toHaveLength(0);
    await a.approveClaim({ externalId: "71", lineIds: ["71"] });
    expect(fake.writes("n11")[0].url.pathname).toBe("/ws/returnService/");
    expect(fake.n11.claims[0].status).toBe("APPROVED");
    await expect(a.approveClaim({ externalId: "71", lineIds: ["71"] })).rejects.toBeInstanceOf(N11SoapError);
  });

  it("parses n11 dates and has no settlement, cargo change or cancel-only service", async () => {
    expect(parseN11Date("16/12/2026")).toBe(Date.UTC(2026, 11, 15, 21));
    expect(parseN11Date("bozuk")).toBe(0);
    const a = n11();
    await expect(a.fetchSettlements()).rejects.toBeInstanceOf(NotSupportedError);
    await expect(a.changeCargoProvider({ externalId: "1", cargoProvider: "X" })).rejects.toBeInstanceOf(
      NotSupportedError,
    );
    await expect(a.cancelOrderLines({ externalId: "1", lines: [], reason: "OUT_OF_STOCK" })).rejects.toBeInstanceOf(
      NotSupportedError,
    );
  });
});

describe("hepsiburada adapter", () => {
  it("supports no order operations until its documentation is verified", async () => {
    const a = hepsiburada();
    await expect(a.updateOrderStatus({ externalId: "1", status: "Picking" })).rejects.toBeInstanceOf(NotSupportedError);
    await expect(
      a.sendInvoiceLink({ externalId: "1", orderNumber: "1", url: "https://x.example/f.pdf" }),
    ).rejects.toBeInstanceOf(NotSupportedError);
    await expect(a.approveClaim({ externalId: "1", lineIds: [] })).rejects.toBeInstanceOf(NotSupportedError);
  });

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
  it("creates every platform's adapter from stored account config", async () => {
    const fake = seeded();
    const registry = createMarketplaceRegistry(deps(fake));
    expect(registry.create("trendyol", { config: { ...FAKE_CREDENTIALS.trendyol } }).code).toBe("trendyol");
    expect(registry.create("n11", { config: { ...FAKE_CREDENTIALS.n11 } }).code).toBe("n11");
    expect(registry.create("hepsiburada", { config: { ...FAKE_CREDENTIALS.hepsiburada } }).code).toBe("hepsiburada");
    expect(registry.create("idefix", { config: { ...FAKE_CREDENTIALS.idefix } }).code).toBe("idefix");
    expect(registry.create("amazon", { config: { ...FAKE_CREDENTIALS.amazon } }).code).toBe("amazon");
    expect(registry.create("ikas", { config: { ...FAKE_CREDENTIALS.ikas } }).code).toBe("ikas");
    expect(() => registry.create("ebay", { config: {} })).toThrow(UnknownMarketplaceError);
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
