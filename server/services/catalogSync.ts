import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import type { AnyDb } from "../db/seed";
import { marketplaceAccounts, orderEvents, orderLines, orders, productChannelListings, products } from "../db/schema";
import { describeMarketplaceError } from "../integrations/describeError";
import type { MarketplaceAdapter, MarketplaceCode, MarketplaceOrder } from "../integrations/types";
import { listConnectedAccounts, type AccountWithConfig } from "./marketplaceAccounts";
import { submitAction, type AdapterResolver } from "./pendingActions";

// Catalog sync (MVP): pulls products and orders from each connected marketplace into the
// tenant's tables and keeps one master stock per product in step across every channel.
// Every write to a marketplace goes through submitAction (safety brake, ADR 0015).

/** Safety stop for runaway pagination. */
const MAX_PAGES = 500;
/** Orders of the last 7 days are read on every sync (Trendyol allows at most two weeks per query). */
export const ORDER_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Marketplaces with a real adapter (ikas is stored but not synced yet). */
export const SYNCABLE_MARKETPLACES: ReadonlySet<string> = new Set(["trendyol", "hepsiburada", "n11"]);

/** Orders that never consumed stock. */
const NO_STOCK_STATUSES = new Set(["Cancelled", "Returned"]);

export interface SyncAccount {
  id: string;
  tenantId: string;
  marketplace: MarketplaceCode;
}

const toDb = (n: number | undefined) => (n === undefined ? null : String(n));

/** orders.external_id is a bigint: numeric ids stay as-is, others get a stable 48-bit hash. */
export function externalIdToNumber(externalId: string): number {
  if (/^\d+$/.test(externalId) && Number.isSafeInteger(Number(externalId))) return Number(externalId);
  return parseInt(createHash("sha256").update(externalId).digest("hex").slice(0, 12), 16);
}

async function loadProductIndex(db: AnyDb, tenantId: string) {
  const rows = await db
    .select({ id: products.id, barcode: products.barcode, sku: products.sku })
    .from(products)
    .where(eq(products.tenantId, tenantId));
  const byBarcode = new Map(rows.map((r) => [r.barcode, r.id]));
  const bySku = new Map(rows.filter((r) => r.sku).map((r) => [r.sku, r.id]));
  return {
    find: (barcode: string, sku: string) => (barcode && byBarcode.get(barcode)) || (sku && bySku.get(sku)) || undefined,
    add: (id: string, barcode: string, sku: string) => {
      byBarcode.set(barcode, id);
      if (sku) bySku.set(sku, id);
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
          .returning({ id: products.id });
        productId = row.id;
        index.add(productId, barcode, item.merchantSku);
        result.created++;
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
  /** Products whose master stock dropped because of new orders. */
  affectedProductIds: string[];
}

/**
 * Pulls recent orders. Orders seen for the first time decrease the master stock of their
 * products, except on the first sync (the imported channel stock already reflects them).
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
  // for orders not stored yet, so re-reading known orders is harmless.
  const from = now.getTime() - ORDER_WINDOW_MS;
  const index = await loadProductIndex(db, account.tenantId);
  const result: OrderSyncResult = { fetched: 0, created: 0, statusChanged: 0, baseline, affectedProductIds: [] };
  const affected = new Set<string>();

  let cursor: string | undefined;
  for (let i = 0; i < MAX_PAGES; i++) {
    const page = await adapter.fetchOrders({ cursor, from, to: now.getTime() });
    for (const order of page.items) {
      result.fetched++;
      const outcome = await upsertOrder(db, account, order);
      if (outcome === "STATUS_CHANGED") result.statusChanged++;
      if (outcome !== "CREATED") continue;
      result.created++;
      if (baseline || NO_STOCK_STATUSES.has(order.status)) continue;
      for (const line of order.lines) {
        const productId = index.find(line.barcode, line.merchantSku);
        if (!productId) continue;
        const [p] = await db
          .select({ totalStock: products.totalStock })
          .from(products)
          .where(eq(products.id, productId));
        await db
          .update(products)
          .set({ totalStock: Math.max(0, p.totalStock - line.quantity) })
          .where(eq(products.id, productId));
        affected.add(productId);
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

async function upsertOrder(
  db: AnyDb,
  account: SyncAccount,
  order: MarketplaceOrder,
): Promise<"CREATED" | "STATUS_CHANGED" | "UNCHANGED"> {
  const externalId = externalIdToNumber(order.externalId);
  const [existing] = await db
    .select({ id: orders.id, status: orders.packageStatus })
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
    if (existing.status === order.status) return "UNCHANGED";
    await db.update(orders).set({ packageStatus: order.status }).where(eq(orders.id, existing.id));
    await db.insert(orderEvents).values(event(existing.id, existing.status)).onConflictDoNothing();
    return "STATUS_CHANGED";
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
    })
    .onConflictDoNothing()
    .returning({ id: orders.id });
  if (!row) return "UNCHANGED"; // a concurrent sync inserted it first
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
      })),
    );
  }
  await db.insert(orderEvents).values(event(row.id, "None")).onConflictDoNothing();
  return "CREATED";
}

export interface PushResult {
  accountId: string;
  marketplace: string;
  outcome: "EXECUTED" | "PENDING" | "FAILED" | "UP_TO_DATE";
  updates: number;
  actionId?: string;
  error?: string;
}

/**
 * Sends each product's master stock (total - reserved) to every connected channel that lists it.
 * Zeroing stock needs approval (safety brake), so such updates wait in the approval queue.
 */
export async function pushStock(
  db: AnyDb,
  ctx: { tenantId: string; userId: string | null },
  productIds: string[],
  resolve: AdapterResolver,
): Promise<PushResult[]> {
  if (productIds.length === 0) return [];
  const rows = await db
    .select({
      listingId: productChannelListings.id,
      marketplace: productChannelListings.marketplace,
      stock: productChannelListings.stock,
      externalId: productChannelListings.externalId,
      merchantSku: productChannelListings.merchantSku,
      barcode: products.barcode,
      totalStock: products.totalStock,
      reservedStock: products.reservedStock,
    })
    .from(productChannelListings)
    .innerJoin(products, eq(products.id, productChannelListings.productId))
    .where(
      and(eq(productChannelListings.tenantId, ctx.tenantId), inArray(productChannelListings.productId, productIds)),
    );

  const results: PushResult[] = [];
  for (const account of await listConnectedAccounts(db, ctx.tenantId)) {
    if (!SYNCABLE_MARKETPLACES.has(account.marketplace)) continue;
    const listings = rows
      .filter((r) => r.marketplace === account.marketplace)
      .map((r) => ({ ...r, desired: Math.max(0, r.totalStock - r.reservedStock) }))
      .filter((r) => r.stock !== r.desired);
    if (listings.length === 0) {
      results.push({ accountId: account.id, marketplace: account.marketplace, outcome: "UP_TO_DATE", updates: 0 });
      continue;
    }
    const submitted = await submitAction(
      db,
      { tenantId: ctx.tenantId, userId: ctx.userId, accountId: account.id, marketplace: account.marketplace },
      {
        type: "UPDATE_STOCK_PRICE",
        updates: listings.map((l) => ({
          barcode: l.barcode,
          merchantSku: l.merchantSku ?? undefined,
          externalId: l.externalId ?? undefined,
          stock: l.desired,
        })),
      },
      resolve,
    );
    results.push({
      accountId: account.id,
      marketplace: account.marketplace,
      outcome: submitted.outcome,
      updates: listings.length,
      actionId: submitted.action.id,
      error: submitted.action.error ?? undefined,
    });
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
  const updated = await db
    .update(products)
    .set({ totalStock: stock })
    .where(and(eq(products.id, productId), eq(products.tenantId, ctx.tenantId)))
    .returning({ id: products.id });
  if (updated.length === 0) return null;
  return pushStock(db, ctx, [productId], resolve);
}

export type PriceResult =
  { ok: true; result: PushResult } | { ok: false; reason: "NOT_FOUND" | "NOT_LISTED" | "NOT_CONNECTED" };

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
  error?: string;
}

export type SyncScope = "all" | "products" | "orders";

/** Full sync of one account: catalog, orders, then pushes stock changed by new orders. */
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
    if (scope !== "orders") summary.products = await syncProducts(db, target, adapter, opts.now);
    if (scope !== "products") {
      summary.orders = await syncOrders(db, target, adapter, opts.now);
      summary.stockPush = await pushStock(
        db,
        { tenantId: account.tenantId, userId: opts.userId ?? null },
        summary.orders.affectedProductIds,
        resolve,
      );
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
