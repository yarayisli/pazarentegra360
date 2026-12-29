import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { AnyDb } from "../db/seed";
import {
  marketplaceAccounts,
  orderEvents,
  orderLines,
  orders,
  pendingActions,
  productChannelListings,
  products,
} from "../db/schema";
import { syncClaims, type ClaimSyncResult } from "./claims";
import { PLATFORMS } from "../integrations/platforms";
import { externalIdToNumber } from "./externalIds";
import { syncSettlements, type SettlementSyncResult } from "./settlements";
import { syncQuestions, type QuestionSyncResult } from "./questions";
import { describeMarketplaceError } from "../integrations/describeError";
import type { MarketplaceAdapter, MarketplaceCode, MarketplaceOrder } from "../integrations/types";
import { listConnectedAccounts, type AccountWithConfig } from "./marketplaceAccounts";
import { submitAction, type AdapterResolver } from "./pendingActions";
import type { OutboundAction, StockPriceItem } from "./safetyGuard";

// Catalog sync (MVP): pulls products and orders from each connected marketplace into the
// tenant's tables and keeps one master stock per product in step across every channel.
// Every write to a marketplace goes through submitAction (safety brake, ADR 0015).

/** Safety stop for runaway pagination. */
const MAX_PAGES = 500;
/** Orders of the last 7 days are read on every sync (Trendyol allows at most two weeks per query). */
export const ORDER_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Platforms with a real adapter (ADR 0022). */
export const SYNCABLE_MARKETPLACES: ReadonlySet<string> = new Set(
  PLATFORMS.filter((p) => p.createAdapter).map((p) => p.code),
);

/**
 * Platforms whose write endpoints are verified against official docs. Hepsiburada's docs could
 * not be read (ADR 0019), so its stock and price stay read-only until they are verified.
 */
export const WRITABLE_MARKETPLACES: ReadonlySet<string> = new Set(
  PLATFORMS.filter((p) => p.createAdapter && p.stockPriceWritable).map((p) => p.code),
);

/** Orders that never consumed stock. */
const NO_STOCK_STATUSES = new Set(["Cancelled", "Returned"]);

/** Superseded stock waits in the approval queue are closed with this note. */
export const SUPERSEDED_NOTE = "Daha yeni stok bilgisi geldiği için bu güncelleme geçersiz kaldı.";

export interface SyncAccount {
  id: string;
  tenantId: string;
  marketplace: MarketplaceCode;
}

const toDb = (n: number | undefined) => (n === undefined ? null : String(n));

/** orders.external_id is a bigint: numeric ids stay as-is, others get a stable 48-bit hash. */
export { externalIdToNumber };

async function loadProductIndex(db: AnyDb, tenantId: string) {
  const rows = await db
    .select({ id: products.id, barcode: products.barcode, sku: products.sku })
    .from(products)
    .where(eq(products.tenantId, tenantId));
  const byBarcode = new Map(rows.map((r) => [r.barcode, r.id]));
  const bySku = new Map(rows.filter((r) => r.sku).map((r) => [r.sku, r.id]));
  // Products first seen on a channel without barcodes (Amazon, Hepsiburada) carry their SKU as barcode.
  const placeholders = new Map(rows.filter((r) => r.sku && r.barcode === r.sku).map((r) => [r.sku, r.id]));
  return {
    /** A barcode-less product with this SKU, which a barcoded item may take over once. */
    placeholder: (sku: string) => (sku ? placeholders.get(sku) : undefined),
    claim: (id: string, barcode: string, sku: string) => {
      placeholders.delete(sku);
      byBarcode.set(barcode, id);
    },
    // Variants often share a stock code, so an item with a barcode matches by barcode only.
    // Items without one (Hepsiburada) match by stock code, which sellers often set to the barcode.
    find: (barcode: string, sku: string): string | undefined =>
      barcode ? byBarcode.get(barcode) : sku ? (bySku.get(sku) ?? byBarcode.get(sku)) : undefined,
    add: (id: string, barcode: string, sku: string) => {
      byBarcode.set(barcode, id);
      if (sku && !bySku.has(sku)) bySku.set(sku, id);
    },
  };
}

export interface ProductSyncResult {
  fetched: number;
  created: number;
  linked: number;
}

/** Pulls the channel catalog: new products are created with the channel stock as master stock. */
export async function syncProducts(
  db: AnyDb,
  account: SyncAccount,
  adapter: MarketplaceAdapter,
  now = new Date(),
): Promise<ProductSyncResult> {
  const index = await loadProductIndex(db, account.tenantId);
  const result: ProductSyncResult = { fetched: 0, created: 0, linked: 0 };
  let cursor: string | undefined;
  for (let i = 0; i < MAX_PAGES; i++) {
    const page = await adapter.fetchProducts({ cursor });
    for (const item of page.items) {
      result.fetched++;
      const barcode = item.barcode || item.merchantSku;
      if (!barcode) continue;
      let productId = index.find(item.barcode, item.merchantSku);
      const placeholder = productId || !item.barcode ? undefined : index.placeholder(item.merchantSku);
      if (placeholder) {
        // The product came from a channel without barcodes; it now gets its real barcode, so a
        // second variant sharing the stock code cannot take it as well.
        await db
          .update(products)
          .set({ barcode: item.barcode })
          .where(
            and(
              eq(products.tenantId, account.tenantId),
              eq(products.id, placeholder),
              eq(products.barcode, item.merchantSku),
            ),
          );
        index.claim(placeholder, item.barcode, item.merchantSku);
        productId = placeholder;
      }
      if (!productId) {
        const [row] = await db
          .insert(products)
          .values({
            tenantId: account.tenantId,
            name: item.title || barcode,
            barcode,
            sku: item.merchantSku || barcode,
            totalStock: Math.max(0, item.stock),
            basePrice: String(item.price),
          })
          .onConflictDoNothing()
          .returning({ id: products.id });
        if (row) {
          productId = row.id;
          result.created++;
        } else {
          // Another product already holds this barcode (e.g. created by a concurrent sync).
          const [found] = await db
            .select({ id: products.id })
            .from(products)
            .where(and(eq(products.tenantId, account.tenantId), eq(products.barcode, barcode)));
          if (!found) continue;
          productId = found.id;
        }
        index.add(productId, barcode, item.merchantSku);
      }
      const listing = {
        active: true,
        price: String(item.price),
        listPrice: toDb(item.listPrice),
        stock: Math.max(0, item.stock),
        externalId: item.externalId || null,
        merchantSku: item.merchantSku || null,
        lastSyncAt: now,
      };
      await db
        .insert(productChannelListings)
        .values({ tenantId: account.tenantId, productId, marketplace: account.marketplace, ...listing })
        .onConflictDoUpdate({
          target: [productChannelListings.productId, productChannelListings.marketplace],
          set: listing,
        });
      result.linked++;
    }
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  await db
    .update(marketplaceAccounts)
    .set({ lastProductSyncAt: now })
    .where(and(eq(marketplaceAccounts.id, account.id), eq(marketplaceAccounts.tenantId, account.tenantId)));
  return result;
}

export interface OrderSyncResult {
  fetched: number;
  created: number;
  statusChanged: number;
  /** True on the account's first order sync: orders are imported without moving stock. */
  baseline: boolean;
  /** Products whose master stock moved because of new or cancelled orders. */
  affectedProductIds: string[];
}

/**
 * Pulls recent orders. Orders seen for the first time take their quantities from master stock,
 * except on the first sync (the imported channel stock already reflects them); a cancelled order
 * gives them back. Moved products are flagged so pushStock sends them, now or on a later run.
 */
export async function syncOrders(
  db: AnyDb,
  account: SyncAccount,
  adapter: MarketplaceAdapter,
  now = new Date(),
): Promise<OrderSyncResult> {
  const [acc] = await db
    .select({ lastOrderSyncAt: marketplaceAccounts.lastOrderSyncAt })
    .from(marketplaceAccounts)
    .where(and(eq(marketplaceAccounts.id, account.id), eq(marketplaceAccounts.tenantId, account.tenantId)));
  const baseline = !acc?.lastOrderSyncAt;
  // Always the whole window: status changes on older packages are caught, and stock only moves
  // for orders not stored yet (or cancelled since), so re-reading known orders is harmless.
  const from = now.getTime() - ORDER_WINDOW_MS;
  const index = await loadProductIndex(db, account.tenantId);
  const result: OrderSyncResult = { fetched: 0, created: 0, statusChanged: 0, baseline, affectedProductIds: [] };
  const affected = new Set<string>();

  const moveStock = async (
    lines: { barcode: string | null; merchantSku: string | null; quantity: number }[],
    sign: 1 | -1,
  ) => {
    for (const line of lines) {
      const productId = index.find(line.barcode ?? "", line.merchantSku ?? "");
      if (!productId) continue;
      // One statement, so concurrent syncs can't lose a sale.
      await db
        .update(products)
        .set({
          totalStock: sql`GREATEST(0, ${products.totalStock} + ${sign * line.quantity})`,
          stockPushDue: true,
        })
        .where(and(eq(products.id, productId), eq(products.tenantId, account.tenantId)));
      affected.add(productId);
    }
  };

  let cursor: string | undefined;
  for (let i = 0; i < MAX_PAGES; i++) {
    const page = await adapter.fetchOrders({ cursor, from, to: now.getTime() });
    for (const order of page.items) {
      result.fetched++;
      const takesStock = !baseline && !NO_STOCK_STATUSES.has(order.status);
      const outcome = await upsertOrder(db, account, order, takesStock);
      if (outcome.kind === "CREATED") {
        result.created++;
        if (takesStock) await moveStock(order.lines, -1);
      } else if (outcome.kind === "STATUS_CHANGED") {
        result.statusChanged++;
        if (outcome.restock) await moveStock(outcome.restock, 1);
      }
    }
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  await db
    .update(marketplaceAccounts)
    .set({ lastOrderSyncAt: now })
    .where(and(eq(marketplaceAccounts.id, account.id), eq(marketplaceAccounts.tenantId, account.tenantId)));
  result.affectedProductIds = [...affected];
  return result;
}

type StoredLine = { barcode: string | null; merchantSku: string | null; quantity: number };
type UpsertOutcome = { kind: "CREATED" | "UNCHANGED" } | { kind: "STATUS_CHANGED"; restock?: StoredLine[] };

async function upsertOrder(
  db: AnyDb,
  account: SyncAccount,
  order: MarketplaceOrder,
  takesStock: boolean,
): Promise<UpsertOutcome> {
  const externalId = externalIdToNumber(order.externalId);
  const [existing] = await db
    .select({
      id: orders.id,
      status: orders.packageStatus,
      stockApplied: orders.stockApplied,
      accountId: orders.accountId,
    })
    .from(orders)
    .where(
      and(
        eq(orders.tenantId, account.tenantId),
        eq(orders.marketplace, account.marketplace),
        eq(orders.externalId, externalId),
      ),
    );
  const event = (orderId: string, fromStatus: string) => ({
    tenantId: account.tenantId,
    orderId,
    orderExternalId: externalId,
    orderNumber: order.orderNumber,
    marketplace: account.marketplace,
    fromStatus,
    toStatus: order.status,
    eventSource: "MARKETPLACE_API",
    idempotencyKey: `sync:${account.marketplace}:${order.externalId}:${order.status}`,
    description: fromStatus === "None" ? "Pazaryerinden sipariş çekildi." : "Pazaryerinde sipariş durumu değişti.",
    operatorName: "Katalog senkronu",
  });

  if (existing) {
    // Orders stored before ADR 0021 learn their account and line ids, so order operations can find them.
    if (!existing.accountId) await backfillOrder(db, account, existing.id, order);
    if (existing.status === order.status) return { kind: "UNCHANGED" };
    // A cancellation gives back the stock this order took (returns are restocked by hand).
    const restock = existing.stockApplied && order.status === "Cancelled";
    // The status guard makes the update win only once if two syncs see the change together.
    const changed = await db
      .update(orders)
      .set({ packageStatus: order.status, ...(restock ? { stockApplied: false } : {}) })
      .where(and(eq(orders.id, existing.id), eq(orders.packageStatus, existing.status)))
      .returning({ id: orders.id });
    if (changed.length === 0) return { kind: "UNCHANGED" };
    await db.insert(orderEvents).values(event(existing.id, existing.status)).onConflictDoNothing();
    if (!restock) return { kind: "STATUS_CHANGED" };
    const lines = await db
      .select({ barcode: orderLines.barcode, merchantSku: orderLines.merchantSku, quantity: orderLines.quantity })
      .from(orderLines)
      .where(eq(orderLines.orderId, existing.id));
    return { kind: "STATUS_CHANGED", restock: lines };
  }

  const [row] = await db
    .insert(orders)
    .values({
      tenantId: account.tenantId,
      marketplace: account.marketplace,
      externalId,
      orderNumber: order.orderNumber,
      packageStatus: order.status,
      customerFirstName: order.customerFirstName || null,
      customerLastName: order.customerLastName || null,
      grossAmount: toDb(order.grossAmount),
      totalPrice: String(order.totalPrice),
      cargoProviderName: order.cargoProviderName || null,
      cargoTrackingNumber: order.cargoTrackingNumber || null,
      orderDate: new Date(order.createdAt),
      stockApplied: takesStock,
      accountId: account.id,
    })
    .onConflictDoNothing()
    .returning({ id: orders.id });
  if (!row) return { kind: "UNCHANGED" }; // a concurrent sync inserted it first
  if (order.lines.length) {
    await db.insert(orderLines).values(
      order.lines.map((l) => ({
        tenantId: account.tenantId,
        orderId: row.id,
        productName: l.productName || l.merchantSku || l.barcode,
        barcode: l.barcode || null,
        merchantSku: l.merchantSku || null,
        quantity: l.quantity,
        price: String(l.price),
        currencyCode: order.currencyCode,
        lineId: lineIdToNumber(l.lineId),
        commissionRate: l.commissionRate === undefined ? null : String(l.commissionRate),
      })),
    );
  }
  await db.insert(orderEvents).values(event(row.id, "None")).onConflictDoNothing();
  return { kind: "CREATED" };
}

const lineIdToNumber = (lineId: string | undefined) =>
  lineId && /^\d+$/.test(lineId) && Number.isSafeInteger(Number(lineId)) ? Number(lineId) : null;

async function backfillOrder(db: AnyDb, account: SyncAccount, orderId: string, order: MarketplaceOrder) {
  await db.update(orders).set({ accountId: account.id }).where(eq(orders.id, orderId));
  const stored = await db
    .select({ id: orderLines.id, barcode: orderLines.barcode, merchantSku: orderLines.merchantSku })
    .from(orderLines)
    .where(and(eq(orderLines.orderId, orderId), isNull(orderLines.lineId)));
  const taken = new Set<string>();
  for (const l of order.lines) {
    const lineId = lineIdToNumber(l.lineId);
    if (lineId === null) continue;
    const match = stored.find(
      (s) =>
        !taken.has(s.id) && (s.barcode ?? "") === (l.barcode || "") && (s.merchantSku ?? "") === (l.merchantSku || ""),
    );
    if (!match) continue;
    taken.add(match.id);
    await db
      .update(orderLines)
      .set({ lineId, commissionRate: l.commissionRate === undefined ? null : String(l.commissionRate) })
      .where(eq(orderLines.id, match.id));
  }
}

export interface PushResult {
  accountId: string;
  marketplace: string;
  /** The most important outcome of this account's writes: FAILED, then PENDING, then EXECUTED. */
  outcome: "EXECUTED" | "PENDING" | "FAILED" | "UP_TO_DATE";
  updates: number;
  /** Updates to 0 waiting for approval in the queue (new or already waiting). */
  pending?: number;
  actionId?: string;
  error?: string;
}

const RANK: Record<PushResult["outcome"], number> = { UP_TO_DATE: 0, EXECUTED: 1, PENDING: 2, FAILED: 3 };

/** A queued wait created by pushStock: one stock-only update for one listing. */
function stockWait(payload: unknown): { barcode: string; stock: number } | null {
  const action = payload as OutboundAction;
  if (action?.type !== "UPDATE_STOCK_PRICE" || action.updates.length !== 1) return null;
  const [u] = action.updates;
  return u.price === undefined && u.stock !== undefined ? { barcode: u.barcode, stock: u.stock } : null;
}

/**
 * Sends master stock (total - reserved) to every writable channel for products flagged as due
 * (optionally only `productIds`). Updates to 0 need approval, so each waits in the queue as its own
 * item and never holds back the other updates. A newer value closes an older wait for the same
 * listing, so an approval can't put back a stale 0. Products stay due when a channel failed and are
 * retried on the next sync.
 */
export async function pushStock(
  db: AnyDb,
  ctx: { tenantId: string; userId: string | null },
  resolve: AdapterResolver,
  productIds?: string[],
  opts: { revert?: NonNullable<StockPriceItem["revert"]> } = {},
): Promise<PushResult[]> {
  if (productIds?.length === 0) return [];
  const due = and(eq(products.tenantId, ctx.tenantId), eq(products.stockPushDue, true));
  const rows = await db
    .select({
      productId: products.id,
      marketplace: productChannelListings.marketplace,
      stock: productChannelListings.stock,
      externalId: productChannelListings.externalId,
      merchantSku: productChannelListings.merchantSku,
      barcode: products.barcode,
      totalStock: products.totalStock,
      reservedStock: products.reservedStock,
    })
    .from(products)
    .leftJoin(productChannelListings, eq(productChannelListings.productId, products.id))
    .where(productIds ? and(due, inArray(products.id, productIds)) : due);
  if (rows.length === 0) return [];

  const waits = (
    await db
      .select({ id: pendingActions.id, accountId: pendingActions.accountId, payload: pendingActions.payload })
      .from(pendingActions)
      .where(
        and(
          eq(pendingActions.tenantId, ctx.tenantId),
          eq(pendingActions.status, "PENDING"),
          eq(pendingActions.actionType, "UPDATE_STOCK_PRICE"),
        ),
      )
  ).flatMap((w) => {
    const wait = stockWait(w.payload);
    return wait ? [{ id: w.id, accountId: w.accountId, ...wait }] : [];
  });
  const supersede = async (ids: string[]) => {
    if (ids.length === 0) return;
    await db
      .update(pendingActions)
      .set({ status: "EXPIRED", error: SUPERSEDED_NOTE, decidedAt: new Date() })
      .where(and(inArray(pendingActions.id, ids), eq(pendingActions.status, "PENDING")));
  };

  const results: PushResult[] = [];
  const keepDue = new Set<string>();
  for (const account of await listConnectedAccounts(db, ctx.tenantId)) {
    if (!WRITABLE_MARKETPLACES.has(account.marketplace)) continue;
    const target = {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      accountId: account.id,
      marketplace: account.marketplace,
    };
    const all = rows
      .filter((r) => r.marketplace === account.marketplace)
      .map((r) => ({ ...r, desired: Math.max(0, r.totalStock - r.reservedStock) }));
    const listings = all.filter((r) => r.stock !== r.desired);
    const result: PushResult = {
      accountId: account.id,
      marketplace: account.marketplace,
      outcome: "UP_TO_DATE",
      updates: 0,
    };
    const note = (outcome: PushResult["outcome"], action?: { id: string; error: string | null }) => {
      if (RANK[outcome] > RANK[result.outcome]) result.outcome = outcome;
      if (action && (!result.actionId || outcome === "FAILED")) result.actionId = action.id;
      if (action?.error) result.error = action.error;
    };
    const waitsFor = (barcode: string) => waits.filter((w) => w.accountId === account.id && w.barcode === barcode);
    const item = (l: (typeof listings)[number]): StockPriceItem => ({
      barcode: l.barcode,
      merchantSku: l.merchantSku ?? undefined,
      externalId: l.externalId ?? undefined,
      stock: l.desired,
      ...(l.desired === 0 && opts.revert?.productId === l.productId ? { revert: opts.revert } : {}),
    });

    // A wait for a value that is no longer wanted would put back stale stock if approved.
    await supersede(
      all.flatMap((l) =>
        waitsFor(l.barcode)
          .filter((w) => w.stock !== l.desired)
          .map((w) => w.id),
      ),
    );

    const restock = listings.filter((l) => l.desired > 0);
    if (restock.length > 0) {
      const submitted = await submitAction(
        db,
        target,
        { type: "UPDATE_STOCK_PRICE", updates: restock.map(item) },
        resolve,
      );
      result.updates += restock.length;
      note(submitted.outcome, submitted.action);
      if (submitted.outcome === "FAILED") restock.forEach((l) => keepDue.add(l.productId));
    }
    for (const l of listings.filter((x) => x.desired === 0)) {
      const existing = waitsFor(l.barcode);
      result.updates++;
      result.pending = (result.pending ?? 0) + 1;
      if (existing.some((w) => w.stock === 0)) {
        note("PENDING");
        continue;
      }
      const submitted = await submitAction(db, target, { type: "UPDATE_STOCK_PRICE", updates: [item(l)] }, resolve);
      note(submitted.outcome, submitted.action);
      if (submitted.outcome === "FAILED") keepDue.add(l.productId);
    }
    results.push(result);
  }

  // Clear the flag only if master stock didn't move meanwhile (a concurrent sync re-flags it).
  const seen = new Map(rows.map((r) => [r.productId, r]));
  for (const [productId, r] of seen) {
    if (keepDue.has(productId)) continue;
    await db
      .update(products)
      .set({ stockPushDue: false })
      .where(
        and(
          eq(products.id, productId),
          eq(products.totalStock, r.totalStock),
          eq(products.reservedStock, r.reservedStock),
        ),
      );
  }
  return results;
}

/** Sets a product's master stock and pushes it to every channel. */
export async function setMasterStock(
  db: AnyDb,
  ctx: { tenantId: string; userId: string | null },
  productId: string,
  stock: number,
  resolve: AdapterResolver,
): Promise<PushResult[] | null> {
  const where = and(eq(products.id, productId), eq(products.tenantId, ctx.tenantId));
  const [before] = await db.select({ totalStock: products.totalStock }).from(products).where(where);
  if (!before) return null;
  const updated = await db
    .update(products)
    .set({ totalStock: stock, stockPushDue: true })
    .where(where)
    .returning({ id: products.id });
  if (updated.length === 0) return null;
  // A rejected wait for 0 undoes this edit (the seller's rule), so the wait remembers the old value.
  const revert = before.totalStock !== stock ? { productId, from: stock, to: before.totalStock } : undefined;
  return pushStock(db, ctx, resolve, [productId], { revert });
}

export type PriceResult =
  | { ok: true; result: PushResult }
  | { ok: false; reason: "NOT_FOUND" | "NOT_LISTED" | "NOT_CONNECTED" | "NOT_SUPPORTED" };

/** Changes the price of one product on one channel (price drops above the threshold need approval). */
export async function setChannelPrice(
  db: AnyDb,
  ctx: { tenantId: string; userId: string | null },
  productId: string,
  marketplace: MarketplaceCode,
  price: number,
  resolve: AdapterResolver,
): Promise<PriceResult> {
  const [row] = await db
    .select({
      listingId: productChannelListings.id,
      price: productChannelListings.price,
      listPrice: productChannelListings.listPrice,
      externalId: productChannelListings.externalId,
      merchantSku: productChannelListings.merchantSku,
      barcode: products.barcode,
    })
    .from(products)
    .leftJoin(
      productChannelListings,
      and(eq(productChannelListings.productId, products.id), eq(productChannelListings.marketplace, marketplace)),
    )
    .where(and(eq(products.id, productId), eq(products.tenantId, ctx.tenantId)));
  if (!row) return { ok: false, reason: "NOT_FOUND" };
  if (!row.listingId) return { ok: false, reason: "NOT_LISTED" };
  if (!WRITABLE_MARKETPLACES.has(marketplace)) return { ok: false, reason: "NOT_SUPPORTED" };
  const account = (await listConnectedAccounts(db, ctx.tenantId)).find((a) => a.marketplace === marketplace);
  if (!account) return { ok: false, reason: "NOT_CONNECTED" };

  const currentPrice = row.price === null ? undefined : Number(row.price);
  const listPrice = row.listPrice === null ? undefined : Number(row.listPrice);
  const submitted = await submitAction(
    db,
    { tenantId: ctx.tenantId, userId: ctx.userId, accountId: account.id, marketplace },
    {
      type: "UPDATE_STOCK_PRICE",
      updates: [
        {
          barcode: row.barcode,
          merchantSku: row.merchantSku ?? undefined,
          externalId: row.externalId ?? undefined,
          price,
          // Keep the strike-through price when it is still above the new price.
          listPrice: listPrice !== undefined && listPrice > price ? listPrice : undefined,
          currentPrice,
        },
      ],
    },
    resolve,
  );
  return {
    ok: true,
    result: {
      accountId: account.id,
      marketplace,
      outcome: submitted.outcome,
      updates: 1,
      actionId: submitted.action.id,
      error: submitted.action.error ?? undefined,
    },
  };
}

export interface AccountSyncSummary {
  accountId: string;
  marketplace: string;
  products?: ProductSyncResult;
  orders?: OrderSyncResult;
  stockPush?: PushResult[];
  questions?: QuestionSyncResult;
  /** Question read failed; kept apart so it never fails the catalog/order sync. */
  questionsError?: string;
  claims?: ClaimSyncResult;
  claimsError?: string;
  settlements?: SettlementSyncResult;
  settlementsError?: string;
  error?: string;
}

export type SyncScope = "all" | "products" | "orders" | "questions" | "claims" | "settlements";

/** Full sync of one account: catalog, orders, then pushes master stock that channels don't have yet. */
export async function syncAccount(
  db: AnyDb,
  account: AccountWithConfig & { tenantId: string },
  resolve: AdapterResolver,
  opts: { scope?: SyncScope; userId?: string | null; now?: Date } = {},
): Promise<AccountSyncSummary> {
  const scope = opts.scope ?? "all";
  const target: SyncAccount = { id: account.id, tenantId: account.tenantId, marketplace: account.marketplace };
  const summary: AccountSyncSummary = { accountId: account.id, marketplace: account.marketplace };
  try {
    const adapter = await resolve({
      tenantId: account.tenantId,
      accountId: account.id,
      marketplace: account.marketplace,
    });
    if (scope === "all" || scope === "products") summary.products = await syncProducts(db, target, adapter, opts.now);
    if (scope === "all" || scope === "orders") {
      summary.orders = await syncOrders(db, target, adapter, opts.now);
      // Every due product, also ones left over from an earlier run that failed or stopped early.
      summary.stockPush = await pushStock(db, { tenantId: account.tenantId, userId: opts.userId ?? null }, resolve);
    }
    if (scope === "all" || scope === "questions") {
      try {
        summary.questions = await syncQuestions(db, target, adapter, opts.now);
      } catch (err) {
        summary.questionsError = describeMarketplaceError(err);
      }
    }
    // Returns and settlements are read only; like questions, a failure never fails the sync.
    if (scope === "all" || scope === "claims") {
      try {
        summary.claims = await syncClaims(db, target, adapter, opts.now);
      } catch (err) {
        summary.claimsError = describeMarketplaceError(err);
      }
    }
    if (scope === "all" || scope === "settlements") {
      try {
        summary.settlements = await syncSettlements(db, target, adapter, opts.now);
      } catch (err) {
        summary.settlementsError = describeMarketplaceError(err);
      }
    }
    await db.update(marketplaceAccounts).set({ lastSyncError: null }).where(eq(marketplaceAccounts.id, account.id));
  } catch (err) {
    summary.error = describeMarketplaceError(err);
    await db
      .update(marketplaceAccounts)
      .set({ lastSyncError: summary.error.slice(0, 500) })
      .where(eq(marketplaceAccounts.id, account.id));
  }
  return summary;
}

/** Scheduled sync of every connected account (worker cron). One failing account does not stop the rest. */
export async function syncAllAccounts(db: AnyDb, resolve: AdapterResolver): Promise<AccountSyncSummary[]> {
  const out: AccountSyncSummary[] = [];
  for (const account of await listConnectedAccounts(db)) {
    if (SYNCABLE_MARKETPLACES.has(account.marketplace)) out.push(await syncAccount(db, account, resolve));
  }
  return out;
}
