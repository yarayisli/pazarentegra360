// In-memory stand-ins for the idefix, Amazon SP-API and ikas APIs, used only by tests (ADR 0022).
// They answer the request shapes in docs/pazaryerleri/{idefix,amazon,ikas}.md; no network access.

import type { FakeOrder, FakeStore } from "./fakeMarketplaces";

/** Line id the fakes give the `index`th line of an order (Trendyol lineId, n11 orderLineId). */
export const fakeLineId = (orderId: string, index: number) => Number(orderId) * 10 + index + 1;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const intParam = (url: URL, name: string, fallback: number) => {
  const v = url.searchParams.get(name);
  return v === null ? fallback : Number(v);
};

const header = (headers: Record<string, string>, name: string) =>
  Object.entries(headers).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];

export const FAKE_PLATFORM_CREDENTIALS = {
  idefix: { vendorId: "4242", apiKey: ["ik", "test"].join("-"), apiSecret: ["is", "test"].join("-") },
  amazon: {
    sellerId: "A1SELLERTEST",
    clientId: ["amzn", "client"].join("-"),
    clientSecret: ["amzn", "secret"].join("-"),
    refreshToken: ["Atzr", "test"].join("|"),
  },
  ikas: {
    storeDomain: "deneme.myikas.com",
    apiClientId: ["ikas", "id"].join("-"),
    apiClientSecret: ["ikas", "sec"].join("-"),
  },
} as const;

export const FAKE_AMAZON_TOKEN = ["amzn", "access"].join("-");
export const FAKE_IKAS_TOKEN = ["ikas", "access"].join("-");
export const FAKE_IKAS_LOCATION = "loc-1";

/** Counts how often each platform issued an access token. */
export const tokenCalls = { amazon: 0, ikas: 0 };

/** "YYYY/MM/DD HH:mm:ss" in Istanbul time (UTC+3) to epoch ms. */
function idefixParse(v: string | null): number | undefined {
  if (!v) return undefined;
  const m = /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(v);
  if (!m) return NaN;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - 3, +m[5], +m[6]);
}

// idefix: one shipment per order, one line per unit (the docs give no quantity).
function idefixLines(o: FakeOrder) {
  const out: Record<string, unknown>[] = [];
  o.lines.forEach((l, i) => {
    for (let n = 0; n < l.quantity; n++) {
      out.push({
        id: fakeLineId(o.id, i) * 100 + n,
        barcode: l.barcode,
        merchantSku: l.sku,
        productName: l.name,
        price: l.price,
        discountedTotalPrice: l.price,
        commissionAmount: l.commissionRate === undefined ? undefined : (l.price * l.commissionRate) / 100,
        itemStatus: o.status,
      });
    }
  });
  return out;
}

export function fakeIdefix(store: FakeStore, url: URL, method: string, headers: Record<string, string>, body: unknown) {
  const c = FAKE_PLATFORM_CREDENTIALS.idefix;
  const token = Buffer.from(`${c.apiKey}:${c.apiSecret}`).toString("base64");
  if (header(headers, "X-API-KEY") !== token) return json(401, { message: "VENDOR_TOKEN_NOT_EXIST" });
  const p = url.pathname;
  const vendor = `/${c.vendorId}/`;
  const input = (body ?? {}) as Record<string, unknown>;

  if (method === "GET" && p === `/pim/pool/${c.vendorId}/list`) {
    const page = intParam(url, "page", 1);
    const limit = intParam(url, "limit", 10);
    const slice = store.products.slice((page - 1) * limit, page * limit);
    return json(200, {
      products: slice.map((x) => ({
        barcode: x.barcode,
        title: x.title,
        vendorStockCode: x.sku,
        price: x.price,
        comparePrice: x.listPrice ?? 0,
        inventoryQuantity: x.stock,
        status: "APPROVED",
      })),
    });
  }
  if (method === "POST" && p === `/pim/catalog/${c.vendorId}/inventory-upload`) {
    const items = (input.items ?? []) as Record<string, unknown>[];
    for (const item of items) {
      const x = store.products.find((q) => q.barcode === item.barcode);
      if (!x) return json(400, { message: `unknown barcode ${String(item.barcode)}` });
      if (typeof item.inventoryQuantity === "number") x.stock = item.inventoryQuantity;
      if (typeof item.price === "number") x.price = item.price;
    }
    return json(200, { batchRequestId: `idx-${items.length}`, status: "completed" });
  }
  if (method === "GET" && p === `/oms/${c.vendorId}/list`) {
    const from = idefixParse(url.searchParams.get("startDate"));
    const to = idefixParse(url.searchParams.get("endDate"));
    if (Number.isNaN(from) || Number.isNaN(to)) return json(400, { message: "date format" });
    const page = intParam(url, "page", 1);
    const limit = intParam(url, "limit", 10);
    const all = store.orders.filter(
      (o) => (from === undefined || o.createdAt >= from) && (to === undefined || o.createdAt <= to),
    );
    const slice = all.slice((page - 1) * limit, page * limit);
    return json(200, {
      totalCount: all.length,
      pageCount: Math.max(1, Math.ceil(all.length / limit)),
      currentPage: page,
      limit,
      items: slice.map((o) => ({
        id: Number(o.id),
        orderNumber: o.number,
        createdAt: new Date(o.createdAt).toISOString(),
        status: o.status,
        customerContactName: o.customer,
        totalPrice: o.total,
        discountedTotalPrice: o.total,
        items: idefixLines(o),
      })),
    });
  }
  const shipment = /^\/oms\/[^/]+\/([^/]+)\/(update-shipment-status|invoice-link|unsupplied|claim-approve)$/.exec(p);
  if (method === "POST" && p.startsWith(`/oms${vendor}`) && shipment) {
    const [, id, op] = shipment;
    if (op === "claim-approve") {
      const claim = store.claims.find((x) => x.id === id);
      if (!claim || claim.status !== "waiting_vendor_approve") return json(400, { message: "claim state" });
      claim.status = "approved";
      return json(200, {});
    }
    const o = store.orders.find((x) => x.id === id);
    if (!o) return json(404, { message: "shipment" });
    if (op === "update-shipment-status") {
      if (input.status === "picking" && o.status === "created") o.status = "shipment_picking";
      else if (input.status === "invoiced" && o.status === "shipment_picking" && input.invoiceNumber) {
        o.status = "shipment_invoiced";
      } else return json(400, { message: "status" });
      return json(200, {});
    }
    if (op === "invoice-link") {
      store.invoiceLinks[id] = String(input.invoiceLink);
      return json(200, {});
    }
    // unsupplied: the old shipment closes and the rest moves to a new shipment.
    const ids = new Set(((input.items ?? []) as { id: number }[]).map((i) => i.id));
    const lines = idefixLines(o);
    if (![...ids].every((i) => lines.some((l) => l.id === i))) return json(400, { message: "item" });
    const keep = o.lines.flatMap((l, i) => {
      const left = Array.from({ length: l.quantity }, (_, n) => fakeLineId(o.id, i) * 100 + n).filter(
        (x) => !ids.has(x),
      );
      return left.length ? [{ ...l, quantity: left.length }] : [];
    });
    o.status = "shipment_unsupplied";
    if (keep.length) store.orders.push({ ...o, id: `${o.id}9`, status: "created", lines: keep });
    return json(200, {});
  }
  if (method === "GET" && p === `/oms/${c.vendorId}/claim-list`) {
    return json(200, {
      totalCount: store.claims.length,
      items: store.claims.map((cl) => ({
        id: Number(cl.id),
        orderNumber: cl.orderNumber,
        createdAt: new Date(cl.createdAt).toISOString(),
        items: cl.items.map((i) => ({
          id: Number(i.id),
          barcode: i.barcode,
          productName: i.name,
          state: cl.status,
          stateName: cl.status === "waiting_vendor_approve" ? "Satıcı onayı bekliyor" : cl.status,
          customerReason: cl.reason,
        })),
      })),
    });
  }
  if (method === "GET" && p === `/pim/vendor/${c.vendorId}/question/filter`) {
    return json(200, {
      items: store.questions.map((q) => ({
        id: Number(q.id),
        product: q.productName,
        question: q.text,
        barcode: store.products.find((x) => x.id === q.productId)?.barcode,
        customerName: q.userName,
        showMyName: q.showUserName,
        createdAt: new Date(q.createdAt).toISOString(),
        isArchived: false,
        productQuestionAnswer: q.answer ? [{ id: 1, answerBody: q.answer }] : [],
      })),
    });
  }
  const answer = /^\/pim\/vendor\/[^/]+\/question\/([^/]+)\/answer$/.exec(p);
  if (method === "POST" && answer && p.startsWith(`/pim/vendor${vendor}`)) {
    const q = store.questions.find((x) => x.id === answer[1]);
    if (!q) return json(404, { message: "question" });
    q.answer = String(input.answer_body);
    return json(200, { id: 539, answerBody: q.answer });
  }
  return json(404, { message: `fake idefix: ${method} ${p}` });
}

export function fakeAmazonToken(raw: unknown) {
  const c = FAKE_PLATFORM_CREDENTIALS.amazon;
  const form = new URLSearchParams(typeof raw === "string" ? raw : "");
  if (
    form.get("grant_type") !== "refresh_token" ||
    form.get("refresh_token") !== c.refreshToken ||
    form.get("client_id") !== c.clientId ||
    form.get("client_secret") !== c.clientSecret
  ) {
    return json(400, { error: "invalid_grant" });
  }
  tokenCalls.amazon++;
  return json(200, { access_token: FAKE_AMAZON_TOKEN, token_type: "bearer", expires_in: 3600 });
}

export function fakeAmazon(store: FakeStore, url: URL, method: string, headers: Record<string, string>, body: unknown) {
  const c = FAKE_PLATFORM_CREDENTIALS.amazon;
  if (header(headers, "x-amz-access-token") !== FAKE_AMAZON_TOKEN)
    return json(403, { errors: [{ code: "Unauthorized" }] });
  const p = url.pathname;
  const listings = `/listings/2021-08-01/items/${c.sellerId}`;
  if (url.searchParams.get("marketplaceIds") !== "A33AVAJ2PDY3EV")
    return json(400, { errors: [{ code: "marketplace" }] });

  if (method === "GET" && p === listings) {
    const size = intParam(url, "pageSize", 10);
    if (size > 20) return json(400, { errors: [{ code: "pageSize" }] });
    const start = Number(url.searchParams.get("pageToken") ?? 0);
    const slice = store.products.slice(start, start + size);
    const next = start + size < store.products.length ? String(start + size) : undefined;
    return json(200, {
      numberOfResults: store.products.length,
      pagination: next ? { nextToken: next } : {},
      items: slice.map((x) => ({
        sku: x.sku,
        summaries: [{ asin: `B0${x.id}`, itemName: x.title, productType: "PRODUCT", status: ["BUYABLE"] }],
        offers: [{ price: { amount: String(x.price), currencyCode: "TRY" } }],
        fulfillmentAvailability: [{ fulfillmentChannelCode: "DEFAULT", quantity: x.stock }],
      })),
    });
  }
  const item = p.startsWith(`${listings}/`) ? decodeURIComponent(p.slice(listings.length + 1)) : undefined;
  if (item !== undefined) {
    const x = store.products.find((q) => q.sku === item);
    if (!x) return json(404, { errors: [{ code: "NOT_FOUND" }] });
    if (method === "GET") return json(200, { sku: x.sku, summaries: [{ productType: "PRODUCT", itemName: x.title }] });
    if (method === "PATCH") {
      const input = (body ?? {}) as {
        productType?: string;
        patches?: { op: string; path: string; value: Record<string, unknown>[] }[];
      };
      if (input.productType !== "PRODUCT")
        return json(200, { sku: x.sku, status: "INVALID", issues: [{ message: "productType" }] });
      for (const patch of input.patches ?? []) {
        if (patch.op !== "merge") return json(200, { sku: x.sku, status: "INVALID", issues: [{ message: "op" }] });
        const v = patch.value[0] ?? {};
        if (patch.path === "/attributes/fulfillment_availability") x.stock = Number(v.quantity);
        else if (patch.path === "/attributes/purchasable_offer") {
          const schedule = (v.our_price as { schedule: { value_with_tax: number }[] }[])[0].schedule[0];
          if (v.currency !== "TRY" || v.marketplace_id !== "A33AVAJ2PDY3EV") {
            return json(200, { sku: x.sku, status: "INVALID", issues: [{ message: "currency" }] });
          }
          x.price = schedule.value_with_tax;
        } else return json(200, { sku: x.sku, status: "INVALID", issues: [{ message: `path ${patch.path}` }] });
      }
      return json(200, { sku: x.sku, status: "ACCEPTED", submissionId: `sub-${x.sku}`, issues: [] });
    }
  }
  if (method === "GET" && p === "/orders/2026-01-01/orders") {
    const created = url.searchParams.get("createdAfter");
    const updated = url.searchParams.get("lastUpdatedAfter");
    if ((created === null) === (updated === null)) return json(400, { errors: [{ code: "InvalidInput" }] });
    if (url.searchParams.get("fulfilledBy") !== "MERCHANT") return json(400, { errors: [{ code: "fulfilledBy" }] });
    const from = Date.parse(created ?? updated ?? "");
    const size = intParam(url, "maxResultsPerPage", 100);
    const start = Number(url.searchParams.get("paginationToken") ?? 0);
    const all = store.orders.filter((o) => o.createdAt >= from);
    const slice = all.slice(start, start + size);
    const next = start + size < all.length ? String(start + size) : undefined;
    return json(200, {
      orders: slice.map((o) => ({
        orderId: o.number,
        createdTime: new Date(o.createdAt).toISOString(),
        lastUpdatedTime: new Date(o.createdAt).toISOString(),
        fulfillment: { fulfillmentStatus: o.status },
        buyer: { buyerName: o.customer },
        proceeds: { grandTotal: { amount: String(o.total), currencyCode: "TRY" } },
        orderItems: o.lines.map((l, i) => ({
          orderItemId: String(fakeLineId(o.id, i)),
          quantityOrdered: l.quantity,
          product: {
            sellerSku: l.sku,
            title: l.name,
            price: { unitPrice: { amount: String(l.price), currencyCode: "TRY" } },
          },
        })),
      })),
      pagination: next ? { nextToken: next } : {},
    });
  }
  return json(404, { errors: [{ code: `fake amazon: ${method} ${p}` }] });
}

export function fakeIkasToken(raw: unknown) {
  const c = FAKE_PLATFORM_CREDENTIALS.ikas;
  const form = new URLSearchParams(typeof raw === "string" ? raw : "");
  if (
    form.get("grant_type") !== "client_credentials" ||
    form.get("client_id") !== c.apiClientId ||
    form.get("client_secret") !== c.apiClientSecret
  ) {
    return json(401, { error: "invalid_client" });
  }
  tokenCalls.ikas++;
  return json(200, { access_token: FAKE_IKAS_TOKEN, token_type: "bearer", expires_in: 14400 });
}

export function fakeIkas(store: FakeStore, url: URL, method: string, headers: Record<string, string>, body: unknown) {
  if (header(headers, "Authorization") !== `Bearer ${FAKE_IKAS_TOKEN}`) return json(401, { message: "unauthorized" });
  if (method !== "POST" || url.pathname !== "/api/v1/admin/graphql") return json(404, {});
  const { query = "", variables = {} } = (body ?? {}) as { query?: string; variables?: Record<string, unknown> };
  const pagination = (variables.pagination ?? {}) as { page?: number; limit?: number };
  const page = pagination.page ?? 1;
  const limit = pagination.limit ?? 50;
  if (limit > 200) return json(200, { errors: [{ message: "limit too large" }] });

  if (query.includes("listProduct")) {
    const slice = store.products.slice((page - 1) * limit, page * limit);
    return json(200, {
      data: {
        listProduct: {
          hasNext: page * limit < store.products.length,
          data: slice.map((x) => ({
            id: x.id,
            name: x.title,
            variants: [
              {
                id: `v-${x.id}`,
                sku: x.sku,
                barcodeList: [x.barcode],
                isActive: true,
                prices: [
                  x.listPrice && x.listPrice > x.price
                    ? { sellPrice: x.listPrice, discountPrice: x.price, priceListId: null }
                    : { sellPrice: x.price, discountPrice: null, priceListId: null },
                ],
                stocks: [{ stockCount: x.stock, stockLocationId: FAKE_IKAS_LOCATION }],
              },
            ],
          })),
        },
      },
    });
  }
  if (query.includes("listStockLocation")) {
    return json(200, { data: { listStockLocation: [{ id: FAKE_IKAS_LOCATION, name: "Depo" }] } });
  }
  if (query.includes("saveProductStockLocations")) {
    const rows = ((variables.input as Record<string, unknown>)?.productStockLocationInputs ?? []) as Record<
      string,
      unknown
    >[];
    for (const r of rows) {
      const x = store.products.find((q) => q.id === r.productId && `v-${q.id}` === r.variantId);
      if (!x || r.stockLocationId !== FAKE_IKAS_LOCATION) return json(200, { errors: [{ message: "stock location" }] });
      x.stock = Number(r.stockCount);
    }
    return json(200, { data: { saveProductStockLocations: true } });
  }
  if (query.includes("saveVariantPrices")) {
    const rows = ((variables.input as Record<string, unknown>)?.variantPriceInputs ?? []) as Record<string, unknown>[];
    for (const r of rows) {
      const x = store.products.find((q) => q.id === r.productId && `v-${q.id}` === r.variantId);
      if (!x) return json(200, { errors: [{ message: "variant" }] });
      const price = r.price as { sellPrice: number; discountPrice?: number };
      x.price = price.discountPrice ?? price.sellPrice;
      x.listPrice = price.discountPrice === undefined ? undefined : price.sellPrice;
    }
    return json(200, { data: { saveVariantPrices: true } });
  }
  if (query.includes("listOrder")) {
    const slice = store.orders.slice((page - 1) * limit, page * limit);
    return json(200, {
      data: {
        listOrder: {
          hasNext: page * limit < store.orders.length,
          data: slice.map((o) => {
            const [firstName, ...rest] = o.customer.split(" ");
            return {
              id: o.id,
              orderNumber: o.number,
              orderedAt: o.createdAt,
              currencyCode: "TRY",
              totalFinalPrice: o.total,
              totalPrice: o.total,
              status: "CREATED",
              orderPackageStatus: o.status,
              customer: { firstName, lastName: rest.join(" ") },
              orderLineItems: o.lines.map((l, i) => {
                const x = store.products.find((q) => q.barcode === l.barcode);
                return {
                  id: String(fakeLineId(o.id, i)),
                  quantity: l.quantity,
                  price: l.price,
                  finalPrice: l.price,
                  variant: { id: x ? `v-${x.id}` : "v-x", sku: l.sku, barcodeList: [l.barcode], name: l.name },
                };
              }),
            };
          }),
        },
      },
    });
  }
  return json(200, { errors: [{ message: "unknown query" }] });
}
