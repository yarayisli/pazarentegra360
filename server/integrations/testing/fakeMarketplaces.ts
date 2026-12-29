// In-memory stand-ins for the Trendyol, n11 and Hepsiburada seller APIs (idefix, Amazon, ikas in fakePlatforms.ts), used only by tests.
// They answer the request shapes documented in docs/pazaryerleri/*.md so adapters, the sync
// service and routes can be exercised end to end without any network access (ADR 0014).

import { HB_LISTING_SIT_URL, HB_LISTING_URL, HB_OMS_SIT_URL, HB_OMS_URL } from "../hepsiburada/adapter";
import { N11_BASE_URL } from "../n11/adapter";
import { escapeXml, stripPrefixes, xmlText } from "../n11/soap";
import { TRENDYOL_PROD_URL, TRENDYOL_STAGE_URL } from "../trendyol/adapter";
import { AMAZON_EU_URL, AMAZON_LWA_URL } from "../amazon/adapter";
import { IDEFIX_OMS_URL, IDEFIX_PIM_URL } from "../idefix/adapter";
import { IKAS_GRAPHQL_URL } from "../ikas/adapter";
import {
  FAKE_PLATFORM_CREDENTIALS,
  fakeLineId,
  fakeAmazon,
  fakeAmazonToken,
  fakeIdefix,
  fakeIkas,
  fakeIkasToken,
} from "./fakePlatforms";

/** Every platform the fakes stand in for. */
export type FakeHost = "trendyol" | "n11" | "hepsiburada" | "idefix" | "amazon" | "ikas";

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
  /** n11 only: commissionRate / sellerCampaignCommissionRate on the line. */
  commissionRate?: number;
  campaignCommissionRate?: number;
}

export { fakeLineId } from "./fakePlatforms";

export interface FakeClaim {
  id: string;
  orderNumber: string;
  /** Trendyol claim item status (e.g. "WaitingInAction") or n11 claim status (e.g. "REQUESTED"). */
  status: string;
  createdAt: number;
  reason: string;
  /** One item per returned unit. */
  items: { id: string; barcode: string; sku: string; name: string; productId?: string }[];
}

export interface FakeSettlement {
  id: string;
  transactionType: string;
  orderNumber?: string;
  barcode?: string;
  shipmentPackageId?: number;
  description?: string;
  debt: number;
  credit: number;
  commissionRate?: number;
  commissionAmount?: number;
  sellerRevenue?: number;
  transactionDate: number;
}

export interface FakeCargoItem {
  parcelUniqueId: number;
  orderNumber: string;
  amount: number;
  desi: number;
  shipmentPackageType: string;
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
  cargoProvider?: string;
}

export interface FakeQuestion {
  id: string;
  text: string;
  /** Fake product id (`FakeProduct.id`) the question is about. */
  productId: string;
  productName: string;
  userName: string;
  showUserName: boolean;
  createdAt: number;
  /** Trendyol status string, or "OPEN"/"CLOSED" for n11. */
  status: string;
  answer?: string;
}

export interface FakeStore {
  products: FakeProduct[];
  orders: FakeOrder[];
  questions: FakeQuestion[];
  claims: FakeClaim[];
  /** Trendyol settlements rows. */
  settlements: FakeSettlement[];
  /** Trendyol otherfinancials DeductionInvoices rows. */
  deductions: FakeSettlement[];
  /** Trendyol cargo invoice items by invoice serial number. */
  cargoInvoices: Record<string, FakeCargoItem[]>;
  /** Invoice links received, by package id (Trendyol) or order number (n11). */
  invoiceLinks: Record<string, string>;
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
  ...FAKE_PLATFORM_CREDENTIALS,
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

export function question(i: number, overrides: Partial<FakeQuestion> = {}): FakeQuestion {
  return {
    id: `${5000 + i}`,
    text: `Soru ${i}: bu ürün ne zaman kargoya verilir?`,
    productId: "p1",
    productName: "Ürün 1",
    userName: "Ayşe Y.",
    showUserName: true,
    createdAt: Date.UTC(2026, 11, 15, 9, i),
    status: "WAITING_FOR_ANSWER",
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
  idefix: FakeStore;
  amazon: FakeStore;
  ikas: FakeStore;
  requests: RecordedRequest[];
  /** Force a platform to answer every request with this status. */
  failures: Partial<Record<FakeHost, number>>;
  /** When set, n11 price/stock tasks come back as REJECT with these reasons. */
  n11RejectReasons?: string[];
  /** When set, every n11 SOAP call answers status=failure with this message. */
  n11SoapFailure?: string;
  fetch: typeof fetch;
  writes: (host: FakeHost) => RecordedRequest[];
}

export function createFakeMarketplaces(seed: Partial<Record<FakeHost, Partial<FakeStore>>> = {}): FakeMarketplaces {
  const store = (s?: Partial<FakeStore>): FakeStore => ({
    products: (s?.products ?? []).map((p) => ({ ...p })),
    orders: (s?.orders ?? []).map((o) => ({ ...o, lines: o.lines.map((l) => ({ ...l })) })),
    questions: (s?.questions ?? []).map((q) => ({ ...q })),
    claims: (s?.claims ?? []).map((c) => ({ ...c, items: c.items.map((i) => ({ ...i })) })),
    settlements: (s?.settlements ?? []).map((r) => ({ ...r })),
    deductions: (s?.deductions ?? []).map((r) => ({ ...r })),
    cargoInvoices: Object.fromEntries(
      Object.entries(s?.cargoInvoices ?? {}).map(([k, v]) => [k, v.map((i) => ({ ...i }))]),
    ),
    invoiceLinks: { ...(s?.invoiceLinks ?? {}) },
  });
  const fake: FakeMarketplaces = {
    trendyol: store(seed.trendyol),
    n11: store(seed.n11),
    hepsiburada: store(seed.hepsiburada),
    idefix: store(seed.idefix),
    amazon: store(seed.amazon),
    ikas: store(seed.ikas),
    requests: [],
    failures: {},
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const headers = { ...((init?.headers as Record<string, string> | undefined) ?? {}) };
      const method = init?.method ?? "GET";
      const raw = typeof init?.body === "string" ? init.body : undefined;
      // SOAP envelopes and token forms stay strings; everything else the adapters send is JSON.
      const body: unknown =
        raw === undefined ? undefined : raw.startsWith("<") || !/^[[{]/.test(raw) ? raw : JSON.parse(raw);
      fake.requests.push({ method, url, headers, body });
      if (marketplaceOf(url) === "trendyol") return trendyol(fake, url, method, headers, body);
      if (marketplaceOf(url) === "n11") return n11(fake, url, method, headers, body);
      if (marketplaceOf(url) === "hepsiburada") return hepsiburada(fake, url, method, headers, body);
      const platform = marketplaceOf(url);
      if (platform === "idefix" || platform === "amazon" || platform === "ikas") {
        if (fake.failures[platform]) return json(fake.failures[platform]!, { message: "fail" });
      }
      if (platform === "idefix") return fakeIdefix(fake.idefix, url, method, headers, body);
      if (url.host === new URL(AMAZON_LWA_URL).host && url.pathname === "/auth/o2/token" && method === "POST") {
        return fakeAmazonToken(body);
      }
      if (platform === "amazon") return fakeAmazon(fake.amazon, url, method, headers, body);
      if (url.host === IKAS_TOKEN_HOST && url.pathname === "/api/admin/oauth/token" && method === "POST") {
        return fakeIkasToken(body);
      }
      if (platform === "ikas") return fakeIkas(fake.ikas, url, method, headers, body);
      throw new Error(`Unexpected host in test: ${url.host}`);
    },
    writes: (host) => fake.requests.filter((r) => isWrite(r) && marketplaceOf(r.url) === host),
  };
  return fake;
}

// n11's SOAP question list is a POST that only reads.
const SOAP_READS = ["GetProductQuestionListRequest", "ClaimReturnListRequest"];
const IKAS_TOKEN_HOST = `deneme.myikas.com`;
function isWrite(r: RecordedRequest) {
  const body = r.body;
  if (r.method === "GET") return false;
  if (typeof body === "string" && SOAP_READS.some((op) => body.includes(`${op}>`))) return false;
  // Access-token requests and GraphQL queries (not mutations) only read.
  if (r.url.pathname.endsWith("/oauth/token") || r.url.pathname === "/auth/o2/token") return false;
  if (body && typeof body === "object" && typeof (body as { query?: unknown }).query === "string") {
    return /^\s*mutation\b/.test((body as { query: string }).query);
  }
  return true;
}

/** Exact hosts the adapters call; matching by suffix would accept look-alike hosts. */
const HOSTS: Record<string, FakeHost> = {
  [new URL(TRENDYOL_PROD_URL).host]: "trendyol",
  [new URL(TRENDYOL_STAGE_URL).host]: "trendyol",
  [new URL(N11_BASE_URL).host]: "n11",
  [new URL(HB_LISTING_URL).host]: "hepsiburada",
  [new URL(HB_LISTING_SIT_URL).host]: "hepsiburada",
  [new URL(HB_OMS_URL).host]: "hepsiburada",
  [new URL(HB_OMS_SIT_URL).host]: "hepsiburada",
  [new URL(IDEFIX_PIM_URL).host]: "idefix",
  [new URL(IDEFIX_OMS_URL).host]: "idefix",
  [new URL(AMAZON_EU_URL).host]: "amazon",
  [new URL(AMAZON_LWA_URL).host]: "amazon",
  [new URL(IKAS_GRAPHQL_URL).host]: "ikas",
  [IKAS_TOKEN_HOST]: "ikas",
};

function marketplaceOf(url: URL): FakeHost | undefined {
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
          cargoProviderName: o.cargoProvider ?? "Trendyol Express",
          cargoTrackingNumber: 7330000000000 + Number(o.id),
          lines: o.lines.map((l, i) => ({
            lineId: fakeLineId(o.id, i),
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
  if (method === "GET" && path === `${base}qna/sellers/${c.supplierId}/questions/filter`) {
    if (url.searchParams.get("supplierId") !== c.supplierId) return json(400, { message: "supplierId required" });
    const start = Number(url.searchParams.get("startDate"));
    const end = Number(url.searchParams.get("endDate"));
    if (end - start > 14 * 24 * 60 * 60 * 1000) return json(400, { message: "max 2 weeks" });
    const page = intParam(url, "page", 0);
    const size = intParam(url, "size", 20);
    if (size > 50) return json(400, { message: "size max 50" });
    const rows = s.questions.filter((q) => inRange(url, q.createdAt));
    return json(200, {
      page,
      size,
      totalElements: rows.length,
      totalPages: Math.ceil(rows.length / size),
      content: rows.slice(page * size, page * size + size).map((q) => ({
        id: Number(q.id),
        text: q.text,
        productName: q.productName,
        userName: q.userName,
        showUserName: q.showUserName,
        creationDate: q.createdAt,
        status: q.status,
        public: true,
        answer: q.answer === undefined ? null : { text: q.answer, creationDate: q.createdAt + 1000 },
      })),
    });
  }
  const answerPath = path.match(/^\/integration\/qna\/sellers\/(\d+)\/questions\/(\d+)\/answers$/);
  if (method === "POST" && answerPath && answerPath[1] === c.supplierId) {
    const q = s.questions.find((x) => x.id === answerPath[2]);
    if (!q) return json(404, { message: "question not found" });
    const text = (body as { text?: string }).text ?? "";
    if (q.status !== "WAITING_FOR_ANSWER") return json(400, { message: "question is not waiting for an answer" });
    if (text.length < 10 || text.length > 2000) return json(400, { message: "text length" });
    q.status = "WAITING_FOR_APPROVE";
    q.answer = text;
    return json(200, { answerId: 9000 + Number(q.id) });
  }
  const pkg = path.match(/^\/integration\/order\/sellers\/(\d+)\/shipment-packages\/(\d+)(\/.*)?$/);
  if (method === "PUT" && pkg && pkg[1] === c.supplierId) {
    const o = s.orders.find((x) => x.id === pkg[2]);
    if (!o) return json(404, { message: "package not found" });
    const sub = pkg[3] ?? "";
    const known = new Set(o.lines.map((_, i) => fakeLineId(o.id, i)));
    const lines = (body as { lines?: { lineId: number; quantity: number }[] }).lines ?? [];
    if (sub === "") {
      const { status } = body as { status: string };
      const next: Record<string, string> = { Picking: "Created", Invoiced: "Picking" };
      if (!next[status] || o.status !== next[status])
        return json(400, { message: `cannot move ${o.status} to ${status}` });
      if (lines.length === 0 || lines.some((l) => !known.has(l.lineId))) return json(400, { message: "bad lines" });
      o.status = status;
      return json(200, {});
    }
    if (sub === "/cargo-providers") {
      const code = (body as { cargoProvider: string }).cargoProvider;
      o.cargoProvider = code;
      return json(200, {});
    }
    if (sub === "/items/unsupplied") {
      if (lines.length === 0 || lines.some((l) => !known.has(l.lineId))) return json(400, { message: "bad lines" });
      const cancelled = new Set(lines.map((l) => l.lineId));
      const rest = o.lines.filter((_, i) => !cancelled.has(fakeLineId(o.id, i)));
      o.status = "Cancelled";
      // A partial cancel opens a new package for the remaining lines.
      if (rest.length > 0)
        s.orders.push({ ...o, id: `${o.id}9`, status: "Picking", lines: rest.map((l) => ({ ...l })) });
      return json(200, {});
    }
  }
  if (method === "POST" && path === `${base}sellers/${c.supplierId}/seller-invoice-links`) {
    const { invoiceLink, shipmentPackageId } = body as { invoiceLink: string; shipmentPackageId: number };
    if (s.invoiceLinks[String(shipmentPackageId)]) return json(409, { message: "invoice already sent" });
    s.invoiceLinks[String(shipmentPackageId)] = invoiceLink;
    return new Response(null, { status: 201 });
  }
  if (method === "GET" && path === `${base}order/sellers/${c.supplierId}/claims`) {
    const page = intParam(url, "page", 0);
    const size = intParam(url, "size", 20);
    const rows = s.claims.filter((x) => inRange(url, x.createdAt));
    return json(200, {
      page,
      size,
      totalPages: Math.ceil(rows.length / size),
      content: rows.slice(page * size, page * size + size).map((x) => ({
        id: x.id,
        claimId: x.id,
        orderNumber: x.orderNumber,
        claimDate: x.createdAt,
        lastModifiedDate: x.createdAt,
        items: x.items.map((i) => ({
          orderLine: { barcode: i.barcode, merchantSku: i.sku, productName: i.name },
          claimItems: [{ id: i.id, claimItemStatus: { name: x.status }, customerClaimItemReason: { name: x.reason } }],
        })),
      })),
    });
  }
  const approve = path.match(/^\/integration\/order\/sellers\/(\d+)\/claims\/([^/]+)\/items\/approve$/);
  if (method === "PUT" && approve && approve[1] === c.supplierId) {
    const claim = s.claims.find((x) => x.id === approve[2]);
    if (!claim) return json(404, { message: "claim not found" });
    if (claim.status !== "WaitingInAction") return json(400, { message: "claim is not waiting" });
    const ids = (body as { claimLineItemIdList: string[] }).claimLineItemIdList;
    if (!ids.every((id) => claim.items.some((i) => i.id === id))) return json(400, { message: "bad claim items" });
    claim.status = "Accepted";
    return json(200, {});
  }
  const finance = `${base}finance/che/sellers/${c.supplierId}`;
  if (method === "GET" && (path === `${finance}/settlements` || path === `${finance}/otherfinancials`)) {
    const start = Number(url.searchParams.get("startDate"));
    const end = Number(url.searchParams.get("endDate"));
    if (!start || !end || end - start > 15 * 24 * 60 * 60 * 1000) return json(400, { message: "max 15 days" });
    const types = (url.searchParams.get("transactionTypes") ?? url.searchParams.get("transactionType") ?? "").split(
      ",",
    );
    if (!types[0]) return json(400, { message: "transactionType required" });
    const source = path.endsWith("/settlements") ? s.settlements : s.deductions;
    const wanted = path.endsWith("/settlements")
      ? (r: FakeSettlement) => types.includes(r.transactionType)
      : () => true;
    const rows = source.filter((r) => wanted(r) && r.transactionDate >= start && r.transactionDate <= end);
    const page = intParam(url, "page", 0);
    const size = intParam(url, "size", 500);
    return json(200, {
      page,
      size,
      totalPages: Math.ceil(rows.length / size),
      totalElements: rows.length,
      content: rows.slice(page * size, page * size + size),
    });
  }
  const cargo = path.match(/^\/integration\/finance\/che\/sellers\/(\d+)\/cargo-invoice\/([^/]+)\/items$/);
  if (method === "GET" && cargo && cargo[1] === c.supplierId) {
    const items = s.cargoInvoices[decodeURIComponent(cargo[2])] ?? [];
    const page = intParam(url, "page", 0);
    const size = intParam(url, "size", 500);
    return json(200, {
      page,
      size,
      totalPages: Math.ceil(items.length / size),
      totalElements: items.length,
      content: items.slice(page * size, page * size + size),
    });
  }
  return json(404, { message: `no route ${method} ${path}` });
}

const xmlResponse = (operation: string, inner: string) =>
  new Response(
    `<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/"><SOAP-ENV:Body>` +
      `<ns3:${operation}Response xmlns:ns3="http://www.n11.com/ws/schemas">${inner}</ns3:${operation}Response>` +
      `</SOAP-ENV:Body></SOAP-ENV:Envelope>`,
    { status: 200, headers: { "Content-Type": "text/xml;charset=UTF-8" } },
  );

const soapFailure = (operation: string, code: string, message: string) =>
  xmlResponse(
    operation,
    `<result><status>failure</status><errorCode>${code}</errorCode><errorMessage>${escapeXml(message)}</errorMessage></result>`,
  );

const N11_SERVICE_OF: Record<string, string> = {
  GetProductQuestionListRequest: "/ws/productService/",
  SaveProductAnswerRequest: "/ws/productService/",
  SaveLinkSellerInvoiceRequest: "/ws/sellerInvoiceService/",
  ClaimReturnListRequest: "/ws/returnService/",
  ClaimReturnApproveRequest: "/ws/returnService/",
};

function n11Soap(fake: FakeMarketplaces, servicePath: string, body: unknown) {
  const c = FAKE_CREDENTIALS.n11;
  const xml = stripPrefixes(typeof body === "string" ? body : "");
  const operation = [
    "GetProductQuestionListRequest",
    "SaveProductAnswerRequest",
    "SaveLinkSellerInvoiceRequest",
    "ClaimReturnListRequest",
    "ClaimReturnApproveRequest",
  ].find((op) => xml.includes(`<${op}>`));
  if (!operation || N11_SERVICE_OF[operation] !== servicePath)
    return new Response("unknown operation", { status: 500 });
  const name = operation.replace(/Request$/, "");
  if (xmlText(xml, "appKey") !== c.appKey || xmlText(xml, "appSecret") !== c.appSecret) {
    return soapFailure(name, "SELLER_API.authentication", "Geçersiz appKey/appSecret");
  }
  if (fake.n11SoapFailure) return soapFailure(name, "SELLER_API.error", fake.n11SoapFailure);
  const s = fake.n11;
  if (operation === "SaveLinkSellerInvoiceRequest") {
    const link = xmlText(xml, "url");
    const orderNumber = xmlText(xml, "orderNumber");
    if (!link || !orderNumber) return soapFailure(name, "SELLER_API.validation", "url ve orderNumber zorunlu");
    s.invoiceLinks[orderNumber] = link;
    return xmlResponse(name, `<result><status>success</status></result><url>${escapeXml(link)}</url>`);
  }
  if (operation === "ClaimReturnListRequest") {
    const currentPage = Number(xmlText(xml, "currentPage")) || 0;
    const status = xmlText(xml, "status") || "REQUESTED";
    const rows = s.claims.filter((x) => status === "ALL" || x.status === status);
    const pageSize = 20;
    const items = rows
      .slice(currentPage * pageSize, currentPage * pageSize + pageSize)
      .map(
        (x) =>
          `<claimReturn><claimReturnId>${x.id}</claimReturnId><status>${x.status}</status>` +
          `<returnReasonType>OTHER</returnReasonType><returnReasonDescription>${escapeXml(x.reason)}</returnReasonDescription>` +
          `<orderNumber>${x.orderNumber}</orderNumber><requestDate>${new Date(x.createdAt).toISOString().slice(0, 10)}</requestDate>` +
          `<productId>${x.items[0]?.productId ?? ""}</productId><productName>${escapeXml(x.items[0]?.name ?? "")}</productName>` +
          `<quantity>${x.items.length}</quantity></claimReturn>`,
      )
      .join("");
    return xmlResponse(
      name,
      `<result><status>success</status></result><pagingData><currentPage>${currentPage}</currentPage>` +
        `<pageSize>${pageSize}</pageSize><totalCount>${rows.length}</totalCount>` +
        `<pageCount>${Math.ceil(rows.length / pageSize)}</pageCount></pagingData>` +
        `<claimReturnList>${items}</claimReturnList>`,
    );
  }
  if (operation === "ClaimReturnApproveRequest") {
    const claim = s.claims.find((x) => x.id === xmlText(xml, "claimReturnId"));
    if (!claim) return soapFailure(name, "SELLER_API.notFound", "İade bulunamadı");
    if (claim.status !== "REQUESTED") return soapFailure(name, "SELLER_API.status", "İade onaylanamaz");
    claim.status = "APPROVED";
    return xmlResponse(name, `<result><status>success</status></result>`);
  }
  if (operation === "GetProductQuestionListRequest") {
    if (
      !/^\d\d\/\d\d\/\d{4}$/.test(xmlText(xml, "startDate")) ||
      !/^\d\d\/\d\d\/\d{4}$/.test(xmlText(xml, "endDate"))
    ) {
      return soapFailure(name, "SELLER_API.validation", "startDate/endDate zorunlu");
    }
    const status = xmlText(xml, "status") || "OPEN";
    const currentPage = Number(xmlText(xml, "currentPage"));
    const pageSize = Number(xmlText(xml, "pageSize"));
    const rows = s.questions.filter((q) => q.status === status);
    const slice = rows.slice(currentPage * pageSize, currentPage * pageSize + pageSize);
    const items = slice
      .map(
        (q) =>
          `<productQuestion><answer>${escapeXml(q.answer ?? "")}</answer><id>${q.id}</id>` +
          `<productId>${Number(q.productId.replace(/\D/g, "")) || 1}</productId>` +
          `<productTitle>${escapeXml(q.productName)}</productTitle><question>${escapeXml(q.text)}</question>` +
          `<questionSubject>Ürün</questionSubject></productQuestion>`,
      )
      .join("");
    return xmlResponse(
      name,
      `<result><status>success</status></result><productQuestions>${items}</productQuestions>` +
        `<pagingData><currentPage>${currentPage}</currentPage><pageSize>${pageSize}</pageSize>` +
        `<totalCount>${rows.length}</totalCount><pageCount>${Math.ceil(rows.length / pageSize)}</pageCount></pagingData>`,
    );
  }
  const q = s.questions.find((x) => x.id === xmlText(xml, "productQuestionId"));
  if (!q) return soapFailure(name, "SELLER_API.notFound", "Soru bulunamadı");
  if (q.status !== "OPEN") return soapFailure(name, "SELLER_API.answered", "Soru daha önce cevaplanmış");
  q.answer = xmlText(xml, "answer");
  q.status = "CLOSED";
  return xmlResponse(name, `<result><status>success</status></result>`);
}

function n11(fake: FakeMarketplaces, url: URL, method: string, headers: Record<string, string>, body: unknown) {
  const c = FAKE_CREDENTIALS.n11;
  if (fake.failures.n11) return json(fake.failures.n11, { message: "fail" });
  if (
    method === "POST" &&
    ["/ws/productService/", "/ws/sellerInvoiceService/", "/ws/returnService/"].includes(url.pathname)
  ) {
    return n11Soap(fake, url.pathname, body);
  }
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
        lines: o.lines.map((l, i) => ({
          orderLineId: fakeLineId(o.id, i),
          commissionRate: l.commissionRate,
          sellerCampaignCommissionRate: l.campaignCommissionRate,
          productName: l.name,
          stockCode: l.sku,
          barcode: l.barcode,
          quantity: l.quantity,
          price: l.price,
        })),
      })),
    });
  }
  if (method === "PUT" && url.pathname === "/rest/order/v1/update") {
    const { lines, status } = body as { lines: { lineId: number }[]; status: string };
    if (status !== "Picking") return json(400, { message: "only Picking" });
    const content = lines.map(({ lineId }) => {
      const o = s.orders.find((x) => x.lines.some((_, i) => fakeLineId(x.id, i) === lineId));
      if (!o || o.status !== "Created") return { lineId, status: "FAILURE", reasons: "Sipariş kalemi uygun değil." };
      o.status = "Picking";
      return { lineId, status: "SUCCESS", reasons: "Başarıyla tamamlandı." };
    });
    return json(200, { content });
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
