import { and, desc, eq, sql } from "drizzle-orm";
import type { AnyDb } from "../db/seed";
import { marketplaceClaims, pendingActions } from "../db/schema";
import type { ClaimStatus, MarketplaceAdapter, MarketplaceClaim, MarketplaceClaimLine } from "../integrations/types";
import type { SyncAccount } from "./catalogSync";
import { supports } from "../integrations/platforms";
import { isMarketplaceCode, submitAction, type AdapterResolver, type PendingActionView } from "./pendingActions";

// Returns (ADR 0021): read from the marketplaces, approved only through the safety brake, where
// APPROVE_CLAIM always waits for a person because it refunds the customer.

export const CLAIM_STATUSES: readonly ClaimStatus[] = ["WAITING", "ACCEPTED", "REJECTED", "CANCELLED", "OTHER"];
const MAX_CLAIM_PAGES = 20;
const CLAIM_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

export interface ClaimSyncResult {
  fetched: number;
  skipped?: "NOT_SUPPORTED";
}

export async function syncClaims(
  db: AnyDb,
  account: SyncAccount,
  adapter: MarketplaceAdapter,
  now = new Date(),
): Promise<ClaimSyncResult> {
  if (!adapter.capabilities.has("fetchClaims")) return { fetched: 0, skipped: "NOT_SUPPORTED" };
  const items: MarketplaceClaim[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < MAX_CLAIM_PAGES; i++) {
    const page = await adapter.fetchClaims({ cursor, from: now.getTime() - CLAIM_WINDOW_MS, to: now.getTime() });
    items.push(...page.items);
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  for (const c of items) {
    if (!c.externalId) continue;
    await db
      .insert(marketplaceClaims)
      .values({
        tenantId: account.tenantId,
        accountId: account.id,
        marketplace: account.marketplace,
        externalId: c.externalId,
        orderNumber: c.orderNumber,
        status: c.status,
        rawStatus: c.rawStatus,
        reason: c.reason || null,
        lines: c.lines,
        claimedAt: c.createdAt > 0 ? new Date(c.createdAt) : now,
      })
      .onConflictDoUpdate({
        target: [marketplaceClaims.accountId, marketplaceClaims.externalId],
        // An approval the panel already sent is not undone by a read that is a moment behind.
        set: {
          status: sql`CASE WHEN ${marketplaceClaims.status} = 'ACCEPTED' AND excluded.status = 'WAITING' THEN ${marketplaceClaims.status} ELSE excluded.status END`,
          rawStatus: sql`excluded.raw_status`,
          lines: sql`excluded.lines`,
          updatedAt: now,
        },
      });
  }
  return { fetched: items.length };
}

export interface ClaimView {
  id: string;
  marketplace: string;
  orderNumber: string;
  status: ClaimStatus;
  rawStatus: string;
  reason: string | null;
  claimedAt: number;
  lines: MarketplaceClaimLine[];
  restocked: boolean;
  /** An approval waiting in the queue. */
  awaitingApproval: boolean;
}

export async function listClaims(db: AnyDb, tenantId: string, status?: ClaimStatus): Promise<ClaimView[]> {
  const conditions = [eq(marketplaceClaims.tenantId, tenantId)];
  if (status) conditions.push(eq(marketplaceClaims.status, status));
  const rows = await db
    .select({ claim: marketplaceClaims, actionStatus: pendingActions.status })
    .from(marketplaceClaims)
    .leftJoin(pendingActions, eq(pendingActions.id, marketplaceClaims.pendingActionId))
    .where(and(...conditions))
    .orderBy(desc(marketplaceClaims.claimedAt))
    .limit(200);
  return rows.map(({ claim, actionStatus }) => ({
    id: claim.id,
    marketplace: claim.marketplace,
    orderNumber: claim.orderNumber,
    status: claim.status as ClaimStatus,
    rawStatus: claim.rawStatus,
    reason: claim.reason,
    claimedAt: claim.claimedAt.getTime(),
    lines: claim.lines as MarketplaceClaimLine[],
    restocked: claim.restockedAt !== null,
    awaitingApproval: actionStatus === "PENDING",
  }));
}

export type ClaimApprovalResult =
  | { ok: true; outcome: "EXECUTED" | "PENDING" | "FAILED"; action: PendingActionView }
  | { ok: false; reason: "NOT_FOUND" | "NOT_WAITING" | "NOT_SUPPORTED" | "ALREADY_QUEUED" };

export async function submitClaimApproval(
  db: AnyDb,
  ctx: { tenantId: string; userId: string | null },
  id: string,
  opts: { restock: boolean },
  resolve: AdapterResolver,
): Promise<ClaimApprovalResult> {
  const [row] = await db
    .select()
    .from(marketplaceClaims)
    .where(and(eq(marketplaceClaims.tenantId, ctx.tenantId), eq(marketplaceClaims.id, id)));
  if (!row) return { ok: false, reason: "NOT_FOUND" };
  if (row.status !== "WAITING") return { ok: false, reason: "NOT_WAITING" };
  if (!isMarketplaceCode(row.marketplace) || !supports(row.marketplace, "approveClaim")) {
    return { ok: false, reason: "NOT_SUPPORTED" };
  }
  if (row.pendingActionId) {
    const waiting = await db
      .select({ id: pendingActions.id })
      .from(pendingActions)
      .where(and(eq(pendingActions.id, row.pendingActionId), eq(pendingActions.status, "PENDING")));
    if (waiting.length) return { ok: false, reason: "ALREADY_QUEUED" };
  }
  const lineIds = [...new Set((row.lines as MarketplaceClaimLine[]).map((l) => l.lineId))];
  const submitted = await submitAction(
    db,
    { tenantId: ctx.tenantId, userId: ctx.userId, accountId: row.accountId, marketplace: row.marketplace },
    { type: "APPROVE_CLAIM", externalId: row.externalId, orderNumber: row.orderNumber, lineIds, restock: opts.restock },
    resolve,
  );
  await db
    .update(marketplaceClaims)
    .set({ pendingActionId: submitted.action.id, updatedAt: new Date() })
    .where(eq(marketplaceClaims.id, row.id));
  return { ok: true, outcome: submitted.outcome, action: submitted.action };
}
