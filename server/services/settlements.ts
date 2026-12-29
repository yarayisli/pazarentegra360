import { and, desc, eq, gte, inArray } from "drizzle-orm";
import type { AnyDb } from "../db/seed";
import { deductionExpectations, orderLines, orders, settlementEntries } from "../db/schema";
import { isTrendyolCargoInvoice, TRENDYOL_SETTLEMENT_WINDOW_MS } from "../integrations/trendyol/adapter";
import type { MarketplaceAdapter, MarketplaceSettlement } from "../integrations/types";
import type { SyncAccount } from "./catalogSync";

// Marketplace deductions (ADR 0021), read only. The statement each marketplace publishes is stored
// as it is, then compared per order with what the seller agreed: commission rate and cargo fee.

const SETTLEMENT_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PAGES_PER_WINDOW = 40;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface SettlementSyncResult {
  fetched: number;
  skipped?: "NOT_SUPPORTED";
}

const toMoney = (n: number | undefined) => (n === undefined ? null : String(Math.round(n * 100) / 100));

export async function syncSettlements(
  db: AnyDb,
  account: SyncAccount,
  adapter: MarketplaceAdapter,
  now = new Date(),
): Promise<SettlementSyncResult> {
  if (!adapter.capabilities.has("fetchSettlements")) return { fetched: 0, skipped: "NOT_SUPPORTED" };
  let fetched = 0;
  const end = now.getTime();
  // The documented range is 15 days at most, so the last 30 days are read in windows.
  for (let to = end; to > end - SETTLEMENT_LOOKBACK_MS; to -= TRENDYOL_SETTLEMENT_WINDOW_MS) {
    const from = Math.max(end - SETTLEMENT_LOOKBACK_MS, to - TRENDYOL_SETTLEMENT_WINDOW_MS);
    let cursor: string | undefined;
    for (let i = 0; i < MAX_PAGES_PER_WINDOW; i++) {
      const page = await adapter.fetchSettlements({ from, to, cursor });
      for (const entry of page.items) await store(db, account, entry);
      fetched += page.items.length;
      cursor = page.nextCursor;
      if (!cursor) break;
    }
  }
  return { fetched };
}

async function store(db: AnyDb, account: SyncAccount, e: MarketplaceSettlement) {
  if (!e.externalId) return;
  const values = {
    tenantId: account.tenantId,
    accountId: account.id,
    marketplace: account.marketplace,
    externalId: e.externalId,
    kind: e.kind,
    rawType: e.type,
    orderNumber: e.orderNumber ?? null,
    packageExternalId: e.packageExternalId ?? null,
    barcode: e.barcode ?? null,
    description: e.description ?? null,
    amount: String(e.amount),
    commissionRate: e.commissionRate === undefined ? null : String(e.commissionRate),
    commissionAmount: toMoney(e.commissionAmount),
    sellerRevenue: toMoney(e.sellerRevenue),
    occurredAt: e.date > 0 ? new Date(e.date) : null,
  };
  const { tenantId: _t, accountId: _a, marketplace: _m, externalId: _e, kind: _k, ...update } = values;
  await db
    .insert(settlementEntries)
    .values(values)
    .onConflictDoUpdate({
      target: [settlementEntries.accountId, settlementEntries.kind, settlementEntries.externalId],
      set: update,
    });
}

// --- Expectations -----------------------------------------------------------------------------

export interface DeductionExpectation {
  marketplace: string;
  /** Percent of the sale. */
  commissionRate: number | null;
  /** Agreed cargo fee per package, TRY. */
  cargoFee: number | null;
  /** Differences up to this many TRY are not flagged. */
  tolerance: number;
}

const num = (v: string | null) => (v === null ? null : Number(v));

export async function listExpectations(db: AnyDb, tenantId: string): Promise<DeductionExpectation[]> {
  const rows = await db.select().from(deductionExpectations).where(eq(deductionExpectations.tenantId, tenantId));
  return rows.map((r) => ({
    marketplace: r.marketplace,
    commissionRate: num(r.commissionRate),
    cargoFee: num(r.cargoFee),
    tolerance: Number(r.tolerance),
  }));
}

export async function saveExpectation(db: AnyDb, tenantId: string, e: DeductionExpectation) {
  const set = {
    commissionRate: e.commissionRate === null ? null : String(e.commissionRate),
    cargoFee: e.cargoFee === null ? null : String(e.cargoFee),
    tolerance: String(e.tolerance),
    updatedAt: new Date(),
  };
  await db
    .insert(deductionExpectations)
    .values({ tenantId, marketplace: e.marketplace, ...set })
    .onConflictDoUpdate({ target: [deductionExpectations.tenantId, deductionExpectations.marketplace], set });
}

// --- Audit ------------------------------------------------------------------------------------

export type DeductionFlagCode =
  | "COMMISSION_ABOVE_EXPECTED"
  | "COMMISSION_RATE_ABOVE_EXPECTED"
  | "CARGO_ABOVE_AGREED"
  | "RETURN_CARGO"
  | "UNEXPLAINED_DEDUCTION"
  | "CARGO_INVOICE_MISMATCH"
  | "UNKNOWN_ORDER";

export interface DeductionFlag {
  code: DeductionFlagCode;
  /** "alert": money the seller did not expect; "info": worth knowing, not necessarily wrong. */
  level: "alert" | "info";
  message: string;
  /** Unexpected amount in TRY, when it can be measured. */
  amount?: number;
}

/** What each marketplace's API lets us check (docs/pazaryerleri/*.md). */
export const DEDUCTION_COVERAGE: Record<string, { level: "FULL" | "RATES_ONLY" | "NONE"; note: string }> = {
  trendyol: {
    level: "FULL",
    note: "Komisyon ve kargo kesintileri Trendyol cari hesap ekstresinden sipariş bazında okunuyor.",
  },
  n11: {
    level: "RATES_ONLY",
    note: "n11 API'si kesinti tutarı vermiyor; yalnızca sipariş satırındaki komisyon oranı karşılaştırılıyor.",
  },
  hepsiburada: { level: "NONE", note: "Hepsiburada'nın hakediş servisi doğrulanamadı; kesinti verisi okunmuyor." },
};

export interface OrderDeductionAudit {
  orderNumber: string;
  marketplace: string;
  orderDate: number | null;
  /** Sales minus returns, as the statement shows them (Trendyol); order line total (n11, estimate). */
  sale: number;
  commission: number;
  commissionRates: number[];
  expectedCommission: number | null;
  cargo: number;
  returnCargo: number;
  expectedCargo: number | null;
  sellerRevenue: number | null;
  /** True when amounts are calculated from rates, not read from a statement. */
  estimated: boolean;
  flags: DeductionFlag[];
}

export interface AccountDeduction {
  id: string;
  marketplace: string;
  type: string;
  description: string | null;
  amount: number;
  date: number | null;
  flag: DeductionFlag | null;
}

export interface DeductionAudit {
  orders: OrderDeductionAudit[];
  deductions: AccountDeduction[];
  summary: { ordersChecked: number; flaggedOrders: number; commission: number; cargo: number; unexplained: number };
  coverage: typeof DEDUCTION_COVERAGE;
  expectations: DeductionExpectation[];
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const tl = (n: number) => `${r2(n).toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} TL`;
// "İade Kargo Bedeli": Turkish İ does not fold to i under /i, so compare the Turkish lower case.
const isReturnCargo = (type: string) => type.toLocaleLowerCase("tr-TR").includes("iade");

export async function auditDeductions(db: AnyDb, tenantId: string, now = new Date()): Promise<DeductionAudit> {
  const since = new Date(now.getTime() - SETTLEMENT_LOOKBACK_MS - 15 * DAY_MS);
  const expectations = await listExpectations(db, tenantId);
  const expect = new Map(expectations.map((e) => [e.marketplace, e]));
  const tolerance = (m: string) => expect.get(m)?.tolerance ?? 1;

  const entries = await db
    .select()
    .from(settlementEntries)
    .where(eq(settlementEntries.tenantId, tenantId))
    .orderBy(desc(settlementEntries.occurredAt));
  const recentOrders = await db
    .select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      marketplace: orders.marketplace,
      orderDate: orders.orderDate,
      packageStatus: orders.packageStatus,
    })
    .from(orders)
    .where(and(eq(orders.tenantId, tenantId), gte(orders.orderDate, since)));
  const known = new Map(recentOrders.map((o) => [`${o.marketplace}:${o.orderNumber}`, o]));

  // Trendyol: per order from the statement.
  const byOrder = new Map<string, OrderDeductionAudit>();
  const audit = (marketplace: string, orderNumber: string, estimated: boolean) => {
    const key = `${marketplace}:${orderNumber}`;
    let a = byOrder.get(key);
    if (!a) {
      const o = known.get(key);
      a = {
        orderNumber,
        marketplace,
        orderDate: o ? o.orderDate.getTime() : null,
        sale: 0,
        commission: 0,
        commissionRates: [],
        expectedCommission: null,
        cargo: 0,
        returnCargo: 0,
        expectedCargo: null,
        sellerRevenue: null,
        estimated,
        flags: [],
      };
      byOrder.set(key, a);
    }
    return a;
  };

  const cargoInvoices = new Map<string, { amount: number; items: number }>();
  const deductions: AccountDeduction[] = [];
  for (const e of entries) {
    const amount = Number(e.amount);
    if (e.kind === "DEDUCTION") {
      const isCargo = isTrendyolCargoInvoice(e.rawType);
      if (isCargo) cargoInvoices.set(e.externalId, { amount, items: cargoInvoices.get(e.externalId)?.items ?? 0 });
      deductions.push({
        id: e.externalId,
        marketplace: e.marketplace,
        type: e.rawType,
        description: e.description,
        amount,
        date: e.occurredAt?.getTime() ?? null,
        flag:
          isCargo || e.orderNumber
            ? null
            : {
                code: "UNEXPLAINED_DEDUCTION",
                level: "alert",
                message: `Siparişe bağlanmayan kesinti: ${e.rawType}${e.description ? ` (${e.description})` : ""}.`,
                amount: Math.abs(amount),
              },
      });
      continue;
    }
    if (e.kind === "CARGO") {
      const invoiceId = e.externalId.split(":")[0];
      const inv = cargoInvoices.get(invoiceId) ?? { amount: 0, items: 0 };
      inv.items += amount;
      cargoInvoices.set(invoiceId, inv);
      if (!e.orderNumber) continue;
      const a = audit(e.marketplace, e.orderNumber, false);
      if (isReturnCargo(e.rawType)) a.returnCargo += Math.abs(amount);
      else a.cargo += Math.abs(amount);
      continue;
    }
    if (!e.orderNumber) continue;
    const a = audit(e.marketplace, e.orderNumber, false);
    if (e.kind === "SALE" || e.kind === "RETURN") {
      a.sale += amount;
      const commission = e.commissionAmount === null ? 0 : Number(e.commissionAmount);
      a.commission += e.kind === "SALE" ? commission : -commission;
      if (e.commissionRate !== null && !a.commissionRates.includes(Number(e.commissionRate))) {
        a.commissionRates.push(Number(e.commissionRate));
      }
      if (e.sellerRevenue !== null) a.sellerRevenue = (a.sellerRevenue ?? 0) + Number(e.sellerRevenue);
    }
  }

  // n11: commission rates from the order lines; amounts are estimates.
  const n11Orders = recentOrders.filter((o) => o.marketplace === "n11" && o.packageStatus !== "Cancelled");
  if (n11Orders.length > 0) {
    const lines = await db
      .select({
        orderId: orderLines.orderId,
        price: orderLines.price,
        quantity: orderLines.quantity,
        rate: orderLines.commissionRate,
      })
      .from(orderLines)
      .where(
        and(
          eq(orderLines.tenantId, tenantId),
          inArray(
            orderLines.orderId,
            n11Orders.map((o) => o.id),
          ),
        ),
      );
    for (const o of n11Orders) {
      const own = lines.filter((l) => l.orderId === o.id && l.rate !== null);
      if (own.length === 0) continue;
      const a = audit("n11", o.orderNumber, true);
      for (const l of own) {
        const sale = Number(l.price) * l.quantity;
        a.sale += sale;
        a.commission += (sale * Number(l.rate)) / 100;
        if (!a.commissionRates.includes(Number(l.rate))) a.commissionRates.push(Number(l.rate));
      }
    }
  }

  for (const a of byOrder.values()) {
    const e = expect.get(a.marketplace);
    const tol = tolerance(a.marketplace);
    a.sale = r2(a.sale);
    a.commission = r2(a.commission);
    a.cargo = r2(a.cargo);
    a.returnCargo = r2(a.returnCargo);
    if (a.sellerRevenue !== null) a.sellerRevenue = r2(a.sellerRevenue);
    if (e?.commissionRate !== null && e?.commissionRate !== undefined) {
      a.expectedCommission = r2((a.sale * e.commissionRate) / 100);
      const highRate = a.commissionRates.filter((r) => r > e.commissionRate! + 0.001);
      if (highRate.length) {
        a.flags.push({
          code: "COMMISSION_RATE_ABOVE_EXPECTED",
          level: "alert",
          message: `Komisyon oranı %${highRate.join(", %")}, beklenen %${e.commissionRate}.`,
        });
      }
      const extra = a.commission - a.expectedCommission;
      if (!a.estimated && extra > tol) {
        a.flags.push({
          code: "COMMISSION_ABOVE_EXPECTED",
          level: "alert",
          message: `Kesilen komisyon ${tl(a.commission)}, beklenen ${tl(a.expectedCommission)}.`,
          amount: r2(extra),
        });
      }
    }
    if (e?.cargoFee !== null && e?.cargoFee !== undefined && !a.estimated) {
      a.expectedCargo = e.cargoFee;
      const extra = a.cargo - e.cargoFee;
      if (extra > tol) {
        a.flags.push({
          code: "CARGO_ABOVE_AGREED",
          level: "alert",
          message: `Kargo kesintisi ${tl(a.cargo)}, anlaşılan ${tl(e.cargoFee)}.`,
          amount: r2(extra),
        });
      }
    }
    if (a.returnCargo > 0) {
      a.flags.push({
        code: "RETURN_CARGO",
        level: "info",
        message: `İade kargo bedeli kesildi: ${tl(a.returnCargo)}.`,
        amount: a.returnCargo,
      });
    }
    if (!a.estimated && !known.has(`${a.marketplace}:${a.orderNumber}`)) {
      a.flags.push({
        code: "UNKNOWN_ORDER",
        level: "info",
        message: "Bu sipariş panelde yok (eski ya da başka hesap).",
      });
    }
  }

  for (const [id, inv] of cargoInvoices) {
    if (inv.items === 0) continue;
    const diff = Math.abs(inv.amount) - Math.abs(inv.items);
    const d = deductions.find((x) => x.id === id);
    if (d && Math.abs(diff) > tolerance(d.marketplace)) {
      d.flag = {
        code: "CARGO_INVOICE_MISMATCH",
        level: "alert",
        message: `Kargo faturası ${tl(Math.abs(inv.amount))}, sipariş kalemlerinin toplamı ${tl(Math.abs(inv.items))}.`,
        amount: r2(Math.abs(diff)),
      };
    }
  }

  const list = [...byOrder.values()].sort(
    (x, y) =>
      Number(y.flags.some((f) => f.level === "alert")) - Number(x.flags.some((f) => f.level === "alert")) ||
      (y.orderDate ?? 0) - (x.orderDate ?? 0),
  );
  return {
    orders: list,
    deductions,
    summary: {
      ordersChecked: list.length,
      flaggedOrders: list.filter((a) => a.flags.some((f) => f.level === "alert")).length,
      commission: r2(list.filter((a) => !a.estimated).reduce((s, a) => s + a.commission, 0)),
      cargo: r2(list.reduce((s, a) => s + a.cargo + a.returnCargo, 0)),
      unexplained: r2(
        deductions.reduce((s, d) => s + (d.flag?.code === "UNEXPLAINED_DEDUCTION" ? Math.abs(d.amount) : 0), 0),
      ),
    },
    coverage: DEDUCTION_COVERAGE,
    expectations,
  };
}
