import type { PackageStatus } from "../../../src/types";
import { createHttpClient } from "../http";
import {
  asArray,
  asRecord,
  chunk,
  clamp,
  money,
  num,
  requireFields,
  splitName,
  str,
  unsupported,
  type AdapterConfig,
  type AdapterDeps,
} from "../common";
import type {
  AdapterMethod,
  CancelReason,
  ClaimApproval,
  ClaimStatus,
  ClaimsQuery,
  InvoiceLink,
  MarketplaceAdapter,
  MarketplaceClaim,
  MarketplaceOrder,
  MarketplaceProduct,
  MarketplaceQuestion,
  OrderLinesCancel,
  OrderStatusUpdate,
  OrdersQuery,
  Page,
  PageRequest,
  QuestionAnswer,
  StockPriceUpdate,
  WriteOptions,
  WriteResult,
} from "../types";

// idefix merchant API (docs/pazaryerleri/idefix.md, developer.idefix.com, verified 2026-12-29).
// Only the production hosts are used: the test hosts need IP whitelisting and use other paths.

export const IDEFIX_PIM_URL = "https://merchantapi.idefix.com/pim/";
export const IDEFIX_OMS_URL = "https://merchantapi.idefix.com/oms/";

export const IDEFIX_CAPABILITIES: readonly AdapterMethod[] = [
  "fetchProducts",
  "fetchOrders",
  "updateStockPrice",
  "updateOrderStatus",
  "sendInvoiceLink",
  "cancelOrderLines",
  "fetchClaims",
  "approveClaim",
  "fetchQuestions",
  "answerQuestion",
];

/** Answer length: the docs give no limit, so the panel's usual upper bound applies. */
export const IDEFIX_ANSWER_MAX = 2000;

const PAGE_MAX = 100;
const QUESTION_PAGE_MAX = 50;
const STOCK_PRICE_BATCH = 100;
const QUESTION_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const CLAIM_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

const STATUS_MAP: Record<string, PackageStatus> = {
  created: "Created",
  shipment_ready: "Created",
  shipment_picking: "Picking",
  shipment_invoiced: "Invoiced",
  shipment_in_cargo: "Shipped",
  shipment_delivered: "Delivered",
  shipment_approved: "Delivered",
  shipment_undeliver: "UnDelivered",
  shipment_cancelled: "Cancelled",
  shipment_unsupplied: "Cancelled",
  // A split shipment is replaced by new shipments under the same order number.
  shipment_split: "Cancelled",
};

export const mapIdefixStatus = (status: string): PackageStatus => STATUS_MAP[status] ?? "Created";

/** Reason ids from `reasons/noship`; idefix lists no force-majeure reason. */
const CANCEL_REASON_ID: Partial<Record<CancelReason, number>> = {
  OUT_OF_STOCK: 500,
  DEFECTIVE: 501,
  WRONG_PRICE: 502,
};

const CLAIM_STATUS: Record<string, ClaimStatus> = {
  waiting_vendor_approve: "WAITING",
  approved: "ACCEPTED",
  decline: "REJECTED",
  vendor_decline_request: "OTHER",
  ready: "OTHER",
  in_cargo: "OTHER",
};

/** idefix dates are Istanbul time (UTC+3, no daylight saving) as "YYYY/MM/DD HH:mm:ss". */
export function idefixDate(ms: number): string {
  const d = new Date(ms + 3 * 60 * 60 * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}/${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

const pageOf1 = (cursor?: string) => {
  const n = cursor ? Number(cursor) : 1;
  return Number.isSafeInteger(n) && n >= 1 ? n : 1;
};

const parseDate = (v: unknown, fallback: number) => {
  if (typeof v === "number") return v;
  const t = Date.parse(str(v));
  return Number.isNaN(t) ? fallback : t;
};

export function createIdefixAdapter(config: AdapterConfig, deps: AdapterDeps = {}): MarketplaceAdapter {
  const { vendorId, apiKey, apiSecret } = requireFields("idefix", config, ["vendorId", "apiKey", "apiSecret"]);
  // Docs (Authorization): X-API-KEY = base64(ApiKey:ApiSecret).
  const token = Buffer.from(`${apiKey}:${apiSecret}`).toString("base64");
  const common = { headers: { "X-API-KEY": token }, ...deps };
  const pim = createHttpClient({ baseUrl: IDEFIX_PIM_URL, ...common });
  const oms = createHttpClient({ baseUrl: IDEFIX_OMS_URL, ...common });
  const vendor = encodeURIComponent(vendorId);
  const now = deps.now ?? Date.now;
  const shipment = (id: string) => `${vendor}/${encodeURIComponent(id)}`;

  async function fetchProducts(query: PageRequest = {}): Promise<Page<MarketplaceProduct>> {
    const page = pageOf1(query.cursor);
    const limit = clamp(query.pageSize, 1, PAGE_MAX, PAGE_MAX);
    const res = asRecord(await pim.get(`pool/${vendor}/list`, { query: { page, limit } }));
    const rows = asArray(res.products).map(asRecord);
    const items = rows.map((p): MarketplaceProduct => ({
      externalId: str(p.barcode),
      barcode: str(p.barcode),
      merchantSku: str(p.vendorStockCode),
      title: str(p.title),
      price: num(p.price),
      listPrice: num(p.comparePrice) > 0 ? num(p.comparePrice) : undefined,
      stock: num(p.inventoryQuantity),
    }));
    return { items, nextCursor: rows.length === limit ? String(page + 1) : undefined };
  }

  async function fetchOrders(query: OrdersQuery = {}): Promise<Page<MarketplaceOrder>> {
    const page = pageOf1(query.cursor);
    const limit = clamp(query.pageSize, 1, PAGE_MAX, 50);
    const res = asRecord(
      await oms.get(`${vendor}/list`, {
        query: {
          page,
          limit,
          startDate: query.from === undefined ? undefined : idefixDate(query.from),
          endDate: query.to === undefined ? undefined : idefixDate(query.to),
          sortByField: "updateAt",
          sortDirection: "desc",
        },
      }),
    );
    let items = asArray(res.items).map(asRecord).map(toOrder);
    if (query.status) items = items.filter((o) => o.status === query.status);
    const pageCount = num(res.pageCount, page);
    return { items, nextCursor: page < pageCount ? String(page + 1) : undefined };
  }

  async function updateStockPrice(updates: StockPriceUpdate[], options: WriteOptions = {}): Promise<WriteResult> {
    if (options.dryRun === true) return { dryRun: true, applied: false };
    const items = updates.map((u) => {
      if (!u.barcode) throw new Error("idefix stok ve fiyat güncellemesi için barkod zorunlu.");
      const item: Record<string, unknown> = { barcode: u.barcode };
      if (u.price !== undefined) {
        item.price = money(u.price);
        // Docs: send 0 when there is no recommended price.
        item.comparePrice = money(u.listPrice ?? 0);
      }
      if (u.stock !== undefined) item.inventoryQuantity = Math.max(0, Math.floor(u.stock));
      return item;
    });
    if (items.length === 0) return { dryRun: false, applied: false };
    const references: string[] = [];
    for (const batch of chunk(items, STOCK_PRICE_BATCH)) {
      const res = asRecord(await pim.post(`catalog/${vendor}/inventory-upload`, { body: { items: batch } }));
      if (res.batchRequestId) references.push(str(res.batchRequestId));
    }
    return { dryRun: false, applied: true, references };
  }

  async function updateOrderStatus(update: OrderStatusUpdate, options: WriteOptions = {}): Promise<WriteResult> {
    if (options.dryRun === true) return { dryRun: true, applied: false };
    if (update.status !== "Picking" && update.status !== "Invoiced") {
      throw new Error("idefix yalnızca Hazırlanıyor (picking) ve Faturalandı (invoiced) bildirimi kabul ediyor.");
    }
    if (update.status === "Invoiced" && !update.invoiceNumber?.trim()) {
      throw new Error("idefix Faturalandı bildirimi için fatura numarası zorunlu.");
    }
    const body =
      update.status === "Picking" ? { status: "picking" } : { status: "invoiced", invoiceNumber: update.invoiceNumber };
    await oms.post(`${shipment(update.externalId)}/update-shipment-status`, { body });
    return { dryRun: false, applied: true };
  }

  async function sendInvoiceLink(invoice: InvoiceLink, options: WriteOptions = {}): Promise<WriteResult> {
    if (!/^https:\/\/\S+$/.test(invoice.url)) throw new Error("Fatura linki https ile başlamalı.");
    if (options.dryRun === true) return { dryRun: true, applied: false };
    await oms.post(`${shipment(invoice.externalId)}/invoice-link`, { body: { invoiceLink: invoice.url } });
    return { dryRun: false, applied: true };
  }

  async function cancelOrderLines(cancel: OrderLinesCancel, options: WriteOptions = {}): Promise<WriteResult> {
    const reasonId = CANCEL_REASON_ID[cancel.reason];
    if (reasonId === undefined) throw new Error("idefix bu iptal nedenini kabul etmiyor.");
    // Dry runs never touch idefix, so the line check only runs for real writes.
    if (options.dryRun === true) return { dryRun: true, applied: false };
    if (cancel.lines.length === 0) throw new Error("İptal edilecek satır seçilmedi.");
    // Each idefix line is one unit, so a line id cancels that unit.
    const items = cancel.lines.map((l) => ({ id: Number(l.lineId), reasonId }));
    await oms.post(`${shipment(cancel.externalId)}/unsupplied`, { body: { items } });
    return { dryRun: false, applied: true };
  }

  async function fetchClaims(query: ClaimsQuery = {}): Promise<Page<MarketplaceClaim>> {
    const to = query.to ?? now();
    const from = query.from ?? to - CLAIM_WINDOW_MS;
    const res = asRecord(
      await oms.get(`${vendor}/claim-list`, { query: { startDate: idefixDate(from), endDate: idefixDate(to) } }),
    );
    return { items: asArray(res.items).map(asRecord).map(toClaim) };
  }

  async function approveClaim(approval: ClaimApproval, options: WriteOptions = {}): Promise<WriteResult> {
    if (options.dryRun === true) return { dryRun: true, applied: false };
    if (approval.lineIds.length === 0) throw new Error("Onaylanacak iade satırı yok.");
    await oms.post(`${shipment(approval.externalId)}/claim-approve`, { body: { claimLineIds: approval.lineIds } });
    return { dryRun: false, applied: true };
  }

  async function fetchQuestions(query: PageRequest = {}): Promise<Page<MarketplaceQuestion>> {
    const page = pageOf1(query.cursor);
    const limit = clamp(query.pageSize, 1, QUESTION_PAGE_MAX, QUESTION_PAGE_MAX);
    const endDate = now();
    const res = await pim.get(`vendor/${vendor}/question/filter`, {
      query: { page, limit, startDate: endDate - QUESTION_WINDOW_MS, endDate, sort: "newest" },
    });
    const body = asRecord(res);
    const rows = (Array.isArray(res) ? res : asArray(body.items ?? body.content ?? body.data)).map(asRecord);
    return { items: rows.map(toQuestion), nextCursor: rows.length === limit ? String(page + 1) : undefined };
  }

  async function answerQuestion(answer: QuestionAnswer, options: WriteOptions = {}): Promise<WriteResult> {
    const text = answer.answer.trim();
    if (text.length < 1 || text.length > IDEFIX_ANSWER_MAX) {
      throw new Error(`idefix yanıtı 1–${IDEFIX_ANSWER_MAX} karakter olmalı (şu an ${text.length}).`);
    }
    if (options.dryRun === true) return { dryRun: true, applied: false };
    const res = asRecord(
      await pim.post(`vendor/${vendor}/question/${encodeURIComponent(answer.externalId)}/answer`, {
        body: { answer_body: text },
      }),
    );
    return { dryRun: false, applied: true, references: res.id === undefined ? [] : [str(res.id)] };
  }

  return {
    code: "idefix",
    capabilities: new Set(IDEFIX_CAPABILITIES),
    fetchProducts,
    fetchOrders,
    updateStockPrice,
    updateOrderStatus,
    sendInvoiceLink,
    cancelOrderLines,
    fetchClaims,
    approveClaim,
    fetchQuestions,
    answerQuestion,
    ...unsupported("idefix", ["fetchSettlements", "changeCargoProvider"]),
  } as MarketplaceAdapter;
}

function toOrder(s: Record<string, unknown>): MarketplaceOrder {
  const name = splitName(str(s.customerContactName));
  const lines = asArray(s.items)
    .map(asRecord)
    .map((l) => {
      const price = num(l.discountedTotalPrice, num(l.price));
      const commission = num(l.commissionAmount, NaN);
      return {
        lineId: str(l.id),
        barcode: str(l.barcode),
        merchantSku: str(l.merchantSku),
        productName: str(l.productName),
        quantity: 1,
        price,
        // The docs give the commission amount per line; the audit compares it as a rate.
        commissionRate: Number.isFinite(commission) && price > 0 ? money((commission / price) * 100) : undefined,
      };
    });
  return {
    externalId: str(s.id),
    orderNumber: str(s.orderNumber),
    status: mapIdefixStatus(str(s.status)),
    currencyCode: "TRY",
    totalPrice: num(s.discountedTotalPrice, num(s.totalPrice)),
    grossAmount: num(s.totalPrice),
    customerFirstName: name.first,
    customerLastName: name.last,
    createdAt: parseDate(s.createdAt, 0),
    lines,
  };
}

function toClaim(c: Record<string, unknown>): MarketplaceClaim {
  const rows = asArray(c.items).map(asRecord);
  const states = rows.map((i) => str(i.state));
  const rawState = states.find((s) => s === "waiting_vendor_approve") ?? states[0] ?? "";
  const lines = rows.map((i) => ({
    lineId: str(i.id),
    barcode: str(i.barcode) || undefined,
    productName: str(i.productName),
    quantity: 1,
    reason: str(i.customerReason) || str(i.platformReason),
  }));
  return {
    externalId: str(c.id),
    orderNumber: str(c.orderNumber),
    status: CLAIM_STATUS[rawState] ?? "OTHER",
    rawStatus: str(rows.find((i) => str(i.state) === rawState)?.stateName) || rawState,
    reason: lines[0]?.reason ?? "",
    createdAt: parseDate(c.createdAt, 0),
    lines,
  };
}

function toQuestion(q: Record<string, unknown>): MarketplaceQuestion {
  const answers = asArray(q.productQuestionAnswer).map(asRecord);
  return {
    externalId: str(q.id),
    text: str(q.question),
    productBarcode: str(q.barcode) || undefined,
    productName: str(q.product) || undefined,
    customerName: q.showMyName === true ? str(q.customerName) || undefined : undefined,
    status: q.isArchived === true ? "CLOSED" : answers.length > 0 ? "ANSWERED" : "WAITING",
    answer: answers.length > 0 ? str(answers[0].answerBody) : undefined,
    createdAt: parseDate(q.createdAt, 0),
  };
}
