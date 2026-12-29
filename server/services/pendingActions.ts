import { and, desc, eq, gt, inArray, isNull, lte, sql } from "drizzle-orm";
import type { AnyDb } from "../db/seed";
import { logger } from "../logger";
import {
  marketplaceClaims,
  marketplaceQuestions,
  orderEvents,
  orders,
  pendingActions,
  productChannelListings,
  products,
  tenants,
} from "../db/schema";
import type { MarketplaceAdapter } from "../integrations/types";
import { isPlatformCode } from "../integrations/platforms";
import { AdapterNotRegisteredError, type MarketplaceCode } from "../integrations/types";
import { externalIdToNumber } from "./externalIds";
import { evaluateAction, type OutboundAction } from "./safetyGuard";

// Safety brake workflow (ADR 0015): risky outbound actions wait here for a human decision.

export const PENDING_ACTION_TTL_MS = 24 * 60 * 60 * 1000;

export type AdapterResolver = (target: ActionTarget) => MarketplaceAdapter | Promise<MarketplaceAdapter>;
export interface ActionTarget {
  tenantId: string;
  accountId: string | null;
  marketplace: MarketplaceCode;
}

export const unavailableAdapterResolver: AdapterResolver = ({ marketplace }) => {
  throw new AdapterNotRegisteredError(marketplace);
};

export const isMarketplaceCode = (v: unknown): v is MarketplaceCode => isPlatformCode(v);

export type PendingActionRow = typeof pendingActions.$inferSelect;

export interface PendingActionView {
  id: string;
  accountId: string | null;
  marketplace: string;
  actionType: string;
  payload: unknown;
  riskReason: string;
  status: string;
  error: string | null;
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
  executedAt: number | null;
}

const toView = (r: PendingActionRow): PendingActionView => ({
  id: r.id,
  accountId: r.accountId,
  marketplace: r.marketplace,
  actionType: r.actionType,
  payload: r.payload,
  riskReason: r.riskReason,
  status: r.status,
  error: r.error,
  createdAt: r.createdAt.getTime(),
  expiresAt: r.expiresAt.getTime(),
  decidedAt: r.decidedAt?.getTime() ?? null,
  executedAt: r.executedAt?.getTime() ?? null,
});

// Dry run first, then the real call. Throws if either step fails.
async function execute(adapter: MarketplaceAdapter, action: OutboundAction): Promise<void> {
  switch (action.type) {
    case "UPDATE_STOCK_PRICE": {
      const updates = action.updates.map(({ barcode, merchantSku, externalId, stock, price, listPrice }) => ({
        barcode,
        merchantSku,
        externalId,
        stock,
        price,
        listPrice,
      }));
      await adapter.updateStockPrice(updates, { dryRun: true });
      await adapter.updateStockPrice(updates, { dryRun: false });
      return;
    }
    case "UPDATE_ORDER_STATUS": {
      const update = {
        externalId: action.externalId,
        status: action.status,
        invoiceNumber: action.invoiceNumber,
        lines: action.lines,
      };
      await adapter.updateOrderStatus(update, { dryRun: true });
      await adapter.updateOrderStatus(update, { dryRun: false });
      return;
    }
    case "ANSWER_QUESTION": {
      const answer = { externalId: action.externalId, answer: action.answer };
      await adapter.answerQuestion(answer, { dryRun: true });
      await adapter.answerQuestion(answer, { dryRun: false });
      return;
    }
    case "CHANGE_CARGO_PROVIDER": {
      const change = { externalId: action.externalId, cargoProvider: action.cargoProvider };
      await adapter.changeCargoProvider(change, { dryRun: true });
      await adapter.changeCargoProvider(change, { dryRun: false });
      return;
    }
    case "SEND_INVOICE_LINK": {
      const { externalId, orderNumber, url, invoiceNumber, invoiceDate } = action;
      const invoice = { externalId, orderNumber, url, invoiceNumber, invoiceDate };
      await adapter.sendInvoiceLink(invoice, { dryRun: true });
      await adapter.sendInvoiceLink(invoice, { dryRun: false });
      return;
    }
    case "CANCEL_ORDER_LINES": {
      const cancel = { externalId: action.externalId, lines: action.lines, reason: action.reason };
      await adapter.cancelOrderLines(cancel, { dryRun: true });
      await adapter.cancelOrderLines(cancel, { dryRun: false });
      return;
    }
    case "APPROVE_CLAIM": {
      const approval = { externalId: action.externalId, lineIds: action.lineIds };
      await adapter.approveClaim(approval, { dryRun: true });
      await adapter.approveClaim(approval, { dryRun: false });
      return;
    }
  }
}

const ORDER_ACTIONS = new Set([
  "UPDATE_ORDER_STATUS",
  "CHANGE_CARGO_PROVIDER",
  "SEND_INVOICE_LINK",
  "CANCEL_ORDER_LINES",
]);

const ORDER_ACTION_LABEL: Record<string, string> = {
  CHANGE_CARGO_PROVIDER: "Kargo firması değişikliği",
  SEND_INVOICE_LINK: "Fatura linki gönderimi",
  CANCEL_ORDER_LINES: "Sipariş ürünü iptali",
};

// Order status actions leave a trace in the append-only event store.
async function recordOrderEvent(db: AnyDb, row: PendingActionRow, outcome: string, userId: string | null) {
  const action = row.payload as OutboundAction;
  if (!ORDER_ACTIONS.has(action.type) || !("orderNumber" in action)) return;
  const label = ORDER_ACTION_LABEL[action.type];
  await db
    .insert(orderEvents)
    .values({
      tenantId: row.tenantId,
      orderExternalId: Number(action.externalId) || null,
      orderNumber: action.orderNumber,
      marketplace: row.marketplace,
      fromStatus: "None",
      toStatus:
        action.type === "UPDATE_ORDER_STATUS"
          ? action.status
          : action.type === "CANCEL_ORDER_LINES"
            ? "Cancelled"
            : "None",
      eventSource: "USER_ACTION",
      idempotencyKey: `pending-action:${row.id}:${outcome}`,
      description: label ? `${label} — onay kuyruğu kararı: ${outcome}` : `Onay kuyruğu kararı: ${outcome}`,
      operatorName: userId,
      payloadSnapshot: { pendingActionId: row.id },
    })
    .onConflictDoNothing();
}

// After a stock/price write reaches the marketplace, the stored channel listing reflects it, so
// the next sync compares against what the channel now has (also for approved queue items).
// Listings are matched by barcode; the stock code is used only when no listing has that barcode,
// because variants often share a stock code.
async function recordListingUpdates(db: AnyDb, row: PendingActionRow) {
  const action = row.payload as OutboundAction;
  if (action.type !== "UPDATE_STOCK_PRICE") return;
  for (const u of action.updates) {
    const scope = and(
      eq(productChannelListings.tenantId, row.tenantId),
      eq(productChannelListings.marketplace, row.marketplace),
    );
    const select = () =>
      db
        .select({ id: productChannelListings.id })
        .from(productChannelListings)
        .innerJoin(products, eq(products.id, productChannelListings.productId));
    let listings = u.barcode ? await select().where(and(scope, eq(products.barcode, u.barcode))) : [];
    if (listings.length === 0 && u.merchantSku) {
      listings = await select().where(and(scope, eq(productChannelListings.merchantSku, u.merchantSku)));
    }
    const set: Partial<typeof productChannelListings.$inferInsert> = { lastSyncAt: new Date() };
    if (u.stock !== undefined) set.stock = u.stock;
    if (u.price !== undefined) set.price = String(u.price);
    for (const l of listings)
      await db.update(productChannelListings).set(set).where(eq(productChannelListings.id, l.id));
  }
}

// An answer the marketplace accepted closes the question locally until the next read confirms it.
async function recordQuestionAnswered(db: AnyDb, row: PendingActionRow) {
  const action = row.payload as OutboundAction;
  if (action.type !== "ANSWER_QUESTION" || !row.accountId) return;
  const now = new Date();
  await db
    .update(marketplaceQuestions)
    .set({ status: "ANSWERED", answer: action.answer, answeredAt: now, updatedAt: now })
    .where(
      and(
        eq(marketplaceQuestions.tenantId, row.tenantId),
        eq(marketplaceQuestions.accountId, row.accountId),
        eq(marketplaceQuestions.externalId, action.externalId),
      ),
    );
}

// What the marketplace accepted shows on the stored order until the next sync reads it back.
async function recordOrderOperation(db: AnyDb, row: PendingActionRow) {
  const action = row.payload as OutboundAction;
  if (action.type !== "UPDATE_ORDER_STATUS" && action.type !== "SEND_INVOICE_LINK") return;
  const where = and(
    eq(orders.tenantId, row.tenantId),
    eq(orders.marketplace, row.marketplace),
    eq(orders.externalId, externalIdToNumber(action.externalId)),
  );
  if (action.type === "UPDATE_ORDER_STATUS") {
    const set: Partial<typeof orders.$inferInsert> = { packageStatus: action.status };
    if (action.invoiceNumber) set.invoiceNumber = action.invoiceNumber;
    await db.update(orders).set(set).where(where);
  } else if (action.type === "SEND_INVOICE_LINK") {
    const set: Partial<typeof orders.$inferInsert> = { invoiceLink: action.url };
    if (action.invoiceNumber) set.invoiceNumber = action.invoiceNumber;
    await db.update(orders).set(set).where(where);
  }
  // Cargo changes and cancellations are read back by the next sync (Trendyol: "check the package
  // after changing the cargo provider"; a cancelled package gives its stock back there, ADR 0019).
}

// An approved return is marked accepted; when the seller asked for it, the returned items go back
// into master stock exactly once and are pushed to the channels by the next sync.
async function recordClaimApproved(db: AnyDb, row: PendingActionRow) {
  const action = row.payload as OutboundAction;
  if (action.type !== "APPROVE_CLAIM" || !row.accountId) return;
  const now = new Date();
  const scope = and(
    eq(marketplaceClaims.tenantId, row.tenantId),
    eq(marketplaceClaims.accountId, row.accountId),
    eq(marketplaceClaims.externalId, action.externalId),
  );
  await db.update(marketplaceClaims).set({ status: "ACCEPTED", updatedAt: now }).where(scope);
  if (!action.restock) return;
  const [claimed] = await db
    .update(marketplaceClaims)
    .set({ restockedAt: now })
    .where(and(scope, isNull(marketplaceClaims.restockedAt)))
    .returning({ lines: marketplaceClaims.lines });
  if (!claimed) return;
  const approved = new Set(action.lineIds);
  for (const line of claimed.lines as {
    lineId: string;
    barcode?: string;
    merchantSku?: string;
    productExternalId?: string;
    quantity: number;
  }[]) {
    if (!approved.has(line.lineId)) continue;
    const productId = await findProductId(db, row.tenantId, row.marketplace, line);
    if (!productId) continue;
    await db
      .update(products)
      .set({ totalStock: sql`${products.totalStock} + ${line.quantity}`, stockPushDue: true })
      .where(and(eq(products.id, productId), eq(products.tenantId, row.tenantId)));
  }
}

async function findProductId(
  db: AnyDb,
  tenantId: string,
  marketplace: string,
  line: { barcode?: string; merchantSku?: string; productExternalId?: string },
): Promise<string | null> {
  if (line.barcode) {
    const [p] = await db
      .select({ id: products.id })
      .from(products)
      .where(and(eq(products.tenantId, tenantId), eq(products.barcode, line.barcode)));
    if (p) return p.id;
  }
  if (line.productExternalId) {
    const [l] = await db
      .select({ id: productChannelListings.productId })
      .from(productChannelListings)
      .where(
        and(
          eq(productChannelListings.tenantId, tenantId),
          eq(productChannelListings.marketplace, marketplace),
          eq(productChannelListings.externalId, line.productExternalId),
        ),
      );
    if (l) return l.id;
  }
  if (line.merchantSku) {
    const found = await db
      .select({ id: products.id })
      .from(products)
      .where(and(eq(products.tenantId, tenantId), eq(products.sku, line.merchantSku)));
    if (found.length === 1) return found[0].id;
  }
  return null;
}

async function runAndFinish(
  db: AnyDb,
  row: PendingActionRow,
  resolve: AdapterResolver,
  userId: string | null,
): Promise<PendingActionRow> {
  const action = row.payload as OutboundAction;
  try {
    const adapter = await resolve({
      tenantId: row.tenantId,
      accountId: row.accountId,
      marketplace: row.marketplace as MarketplaceCode,
    });
    await execute(adapter, action);
    const [done] = await db
      .update(pendingActions)
      .set({ status: "EXECUTED", executedAt: new Date() })
      .where(eq(pendingActions.id, row.id))
      .returning();
    // The marketplace already applied the write: a local bookkeeping error must not turn it into FAILED.
    try {
      await recordListingUpdates(db, row);
      await recordQuestionAnswered(db, row);
      await recordOrderOperation(db, row);
      await recordClaimApproved(db, row);
      await recordOrderEvent(db, row, "EXECUTED", userId);
    } catch (err) {
      logger.error({ err, pendingActionId: row.id }, "bookkeeping after an executed action failed");
    }
    return done;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const [failed] = await db
      .update(pendingActions)
      .set({ status: "FAILED", error: message })
      .where(eq(pendingActions.id, row.id))
      .returning();
    await recordOrderEvent(db, row, "FAILED", userId);
    return failed;
  }
}

export type SubmitResult =
  { outcome: "EXECUTED" | "FAILED"; action: PendingActionView } | { outcome: "PENDING"; action: PendingActionView };

// Entry point for every outbound write: evaluates the rules, then either runs the action
// or parks it for approval. A parked action never reaches the marketplace adapter.
export async function submitAction(
  db: AnyDb,
  ctx: { tenantId: string; userId: string | null; accountId: string | null; marketplace: MarketplaceCode },
  action: OutboundAction,
  resolve: AdapterResolver,
  now = new Date(),
): Promise<SubmitResult> {
  const [tenant] = await db
    .select({ pct: tenants.priceDropThresholdPct })
    .from(tenants)
    .where(eq(tenants.id, ctx.tenantId));
  const verdict = evaluateAction(action, { priceDropThresholdPct: tenant?.pct });
  const allowed = verdict.decision === "ALLOW";
  const [row] = await db
    .insert(pendingActions)
    .values({
      tenantId: ctx.tenantId,
      accountId: ctx.accountId,
      marketplace: ctx.marketplace,
      actionType: action.type,
      payload: action,
      riskReason: allowed ? "Risk yok" : verdict.reason,
      status: allowed ? "APPROVED" : "PENDING",
      createdBy: ctx.userId,
      expiresAt: new Date(now.getTime() + PENDING_ACTION_TTL_MS),
      decidedAt: allowed ? now : null,
    })
    .returning();
  if (!allowed) return { outcome: "PENDING", action: toView(row) };
  const finished = await runAndFinish(db, row, resolve, ctx.userId);
  return { outcome: finished.status === "EXECUTED" ? "EXECUTED" : "FAILED", action: toView(finished) };
}

export async function listPendingActions(db: AnyDb, tenantId: string, status?: string): Promise<PendingActionView[]> {
  const rows = await db
    .select()
    .from(pendingActions)
    .where(
      status
        ? and(eq(pendingActions.tenantId, tenantId), eq(pendingActions.status, status))
        : eq(pendingActions.tenantId, tenantId),
    )
    .orderBy(desc(pendingActions.createdAt))
    .limit(200);
  return rows.map(toView);
}

export type DecisionResult =
  { ok: true; action: PendingActionView } | { ok: false; reason: "NOT_FOUND" | "NOT_PENDING" };

// Claims the row atomically (PENDING → decided), so a double approve or a race can never
// run the action twice. Expired rows cannot be claimed even if the expiry job is late.
async function claim(
  db: AnyDb,
  tenantId: string,
  id: string,
  status: "APPROVED" | "REJECTED",
  userId: string,
  now: Date,
): Promise<{ row?: PendingActionRow; reason?: "NOT_FOUND" | "NOT_PENDING" }> {
  const [row] = await db
    .update(pendingActions)
    .set({ status, decidedBy: userId, decidedAt: now })
    .where(
      and(
        eq(pendingActions.id, id),
        eq(pendingActions.tenantId, tenantId),
        eq(pendingActions.status, "PENDING"),
        gt(pendingActions.expiresAt, now),
      ),
    )
    .returning();
  if (row) return { row };
  const [existing] = await db
    .select({ id: pendingActions.id })
    .from(pendingActions)
    .where(and(eq(pendingActions.id, id), eq(pendingActions.tenantId, tenantId)));
  return { reason: existing ? "NOT_PENDING" : "NOT_FOUND" };
}

export async function approveAction(
  db: AnyDb,
  tenantId: string,
  id: string,
  userId: string,
  resolve: AdapterResolver,
  now = new Date(),
): Promise<DecisionResult> {
  const claimed = await claim(db, tenantId, id, "APPROVED", userId, now);
  if (!claimed.row) return { ok: false, reason: claimed.reason! };
  const finished = await runAndFinish(db, claimed.row, resolve, userId);
  return { ok: true, action: toView(finished) };
}

export async function rejectAction(
  db: AnyDb,
  tenantId: string,
  id: string,
  userId: string,
  now = new Date(),
): Promise<DecisionResult> {
  const claimed = await claim(db, tenantId, id, "REJECTED", userId, now);
  if (!claimed.row) return { ok: false, reason: claimed.reason! };
  await recordOrderEvent(db, claimed.row, "REJECTED", userId);
  try {
    await restoreRejectedStock(db, claimed.row, now);
  } catch (err) {
    logger.error({ err, actionId: claimed.row.id }, "restoring stock after a rejection failed");
  }
  return { ok: true, action: toView(claimed.row) };
}

export const REJECTED_STOCK_NOTE = "Stoğu 0'a çekme reddedildi; stok eski değerine döndü.";

// Rejecting a panel edit that set stock to 0 undoes the edit: master stock goes back to its old
// value (only if nothing changed it since), and the same edit's waits on other channels close.
async function restoreRejectedStock(db: AnyDb, row: PendingActionRow, now: Date) {
  const action = row.payload as OutboundAction;
  if (action.type !== "UPDATE_STOCK_PRICE") return;
  for (const { revert } of action.updates) {
    if (!revert) continue;
    const restored = await db
      .update(products)
      .set({ totalStock: revert.to, stockPushDue: true })
      .where(
        and(
          eq(products.id, revert.productId),
          eq(products.tenantId, row.tenantId),
          eq(products.totalStock, revert.from),
        ),
      )
      .returning({ id: products.id });
    if (restored.length === 0) continue;
    const siblings = await db
      .select({ id: pendingActions.id, payload: pendingActions.payload })
      .from(pendingActions)
      .where(
        and(
          eq(pendingActions.tenantId, row.tenantId),
          eq(pendingActions.status, "PENDING"),
          eq(pendingActions.actionType, "UPDATE_STOCK_PRICE"),
        ),
      );
    const ids = siblings
      .filter((s) => {
        const p = s.payload as OutboundAction;
        return p.type === "UPDATE_STOCK_PRICE" && p.updates.some((u) => u.revert?.productId === revert.productId);
      })
      .map((s) => s.id);
    if (ids.length === 0) continue;
    await db
      .update(pendingActions)
      .set({ status: "EXPIRED", error: REJECTED_STOCK_NOTE, decidedAt: now })
      .where(and(inArray(pendingActions.id, ids), eq(pendingActions.status, "PENDING")));
  }
}

// Marks overdue PENDING rows EXPIRED; returns how many changed.
export async function expirePendingActions(db: AnyDb, now = new Date()): Promise<number> {
  const rows = await db
    .update(pendingActions)
    .set({ status: "EXPIRED", decidedAt: now })
    .where(and(eq(pendingActions.status, "PENDING"), lte(pendingActions.expiresAt, now)))
    .returning({ id: pendingActions.id });
  return rows.length;
}
