import { and, eq } from "drizzle-orm";
import type { AnyDb } from "../db/seed";
import { marketplaceAccounts, orderLines, orders, pendingActions } from "../db/schema";
import { PLATFORMS } from "../integrations/platforms";
import { TRENDYOL_INVOICE_NUMBER } from "../integrations/trendyol/adapter";
import { N11_INVOICE_URL, N11_INVOICE_URL_MAX } from "../integrations/n11/adapter";
import type { AdapterMethod, CancelReason, OrderOperation } from "../integrations/types";
import { isMarketplaceCode, submitAction, type AdapterResolver, type PendingActionView } from "./pendingActions";
import type { OutboundAction } from "./safetyGuard";

// Order operations from the panel (ADR 0021): every one goes through the safety brake. Invoice
// links and cancellations always wait for approval; status notices and cargo changes run at once.

export type { OrderOperation };

/** Which operations each platform's documented API supports (ADR 0022: from the platform definitions). */
export const ORDER_OPERATIONS: Readonly<Record<string, readonly OrderOperation[]>> = Object.fromEntries(
  PLATFORMS.map((p) => [p.code, p.orderOperations]),
);

/** Turkish names of the operations, for the platform list. */
export const ORDER_OPERATION_LABEL: Readonly<Record<OrderOperation, string>> = {
  PICKING: "Hazırlanıyor bildirimi",
  INVOICED: "Faturalandı bildirimi",
  CARGO_PROVIDER: "Kargo firması değiştirme",
  INVOICE_LINK: "Fatura linki",
  CANCEL_LINES: "Ürün iptali",
};

/** The adapter method each operation needs; a test keeps this table in step with the adapters. */
export const OPERATION_METHOD: Record<OrderOperation, AdapterMethod> = {
  PICKING: "updateOrderStatus",
  INVOICED: "updateOrderStatus",
  CARGO_PROVIDER: "changeCargoProvider",
  INVOICE_LINK: "sendInvoiceLink",
  CANCEL_LINES: "cancelOrderLines",
};

/** Package status an operation may start from (Trendyol: Picking first, then Invoiced). */
const ALLOWED_FROM: Record<OrderOperation, readonly string[]> = {
  PICKING: ["Created"],
  INVOICED: ["Picking"],
  CARGO_PROVIDER: ["Created", "Picking", "Invoiced"],
  INVOICE_LINK: ["Created", "Picking", "Invoiced", "Shipped", "Delivered"],
  CANCEL_LINES: ["Created", "Picking", "Invoiced"],
};

export const CARGO_PROVIDERS: Readonly<Record<string, Readonly<Record<string, string>>>> = Object.fromEntries(
  PLATFORMS.flatMap((p) => (p.cargoProviders ? [[p.code, p.cargoProviders]] : [])),
);

export const CANCEL_REASONS: Record<CancelReason, string> = {
  OUT_OF_STOCK: "Stok tükendi",
  DEFECTIVE: "Kusurlu ürün",
  WRONG_PRICE: "Hatalı fiyat",
  FORCE_MAJEURE: "Mücbir sebep",
};

export type OrderOperationRequest =
  | { type: "PICKING" }
  | { type: "INVOICED"; invoiceNumber?: string }
  | { type: "CARGO_PROVIDER"; cargoProvider: string }
  | { type: "INVOICE_LINK"; url: string; invoiceNumber?: string; invoiceDate?: number }
  | { type: "CANCEL_LINES"; lineIds: string[]; reason: CancelReason };

export type OrderOperationResult =
  | { ok: true; outcome: "EXECUTED" | "PENDING" | "FAILED"; action: PendingActionView }
  | {
      ok: false;
      reason:
        | "NOT_FOUND"
        | "NOT_SUPPORTED"
        | "NOT_CONNECTED"
        | "INVALID_STATE"
        | "INVALID"
        | "NO_LINE_IDS"
        | "ALREADY_QUEUED";
      message: string;
    };

const fail = (reason: Extract<OrderOperationResult, { ok: false }>["reason"], message: string) =>
  ({ ok: false, reason, message }) as const;

export async function submitOrderOperation(
  db: AnyDb,
  ctx: { tenantId: string; userId: string | null },
  orderId: string,
  request: OrderOperationRequest,
  resolve: AdapterResolver,
): Promise<OrderOperationResult> {
  const [order] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.tenantId, ctx.tenantId), eq(orders.id, orderId)));
  if (!order) return fail("NOT_FOUND", "Sipariş bulunamadı.");
  const marketplace = order.marketplace;
  if (!isMarketplaceCode(marketplace) || !(ORDER_OPERATIONS[marketplace] ?? []).includes(request.type)) {
    return fail("NOT_SUPPORTED", "Bu işlem bu pazaryerinin API'sinde yok; pazaryeri panelinden yapılmalı.");
  }
  if (!ALLOWED_FROM[request.type].includes(order.packageStatus)) {
    return fail("INVALID_STATE", `Sipariş "${order.packageStatus}" durumundayken bu işlem yapılamaz.`);
  }
  const accountId = order.accountId ?? (await firstAccountId(db, ctx.tenantId, marketplace));
  if (!accountId) return fail("NOT_CONNECTED", "Bu pazaryerinin bağlı hesabı yok.");

  const lines = await db
    .select({ lineId: orderLines.lineId, quantity: orderLines.quantity })
    .from(orderLines)
    .where(and(eq(orderLines.tenantId, ctx.tenantId), eq(orderLines.orderId, order.id)));
  const known = lines.flatMap((l) => (l.lineId === null ? [] : [{ lineId: String(l.lineId), quantity: l.quantity }]));
  const needsLines = request.type === "PICKING" || request.type === "INVOICED" || request.type === "CANCEL_LINES";
  if (needsLines && known.length < lines.length) {
    return fail("NO_LINE_IDS", "Sipariş satır kimlikleri henüz okunmadı; önce senkron yapın.");
  }

  const externalId = String(order.externalId);
  const base = { externalId, orderNumber: order.orderNumber };
  let action: OutboundAction;
  switch (request.type) {
    case "PICKING":
      action = { type: "UPDATE_ORDER_STATUS", ...base, status: "Picking", lines: known };
      break;
    case "INVOICED": {
      const invoiceNumber = request.invoiceNumber?.trim() || undefined;
      if (invoiceNumber && !TRENDYOL_INVOICE_NUMBER.test(invoiceNumber)) {
        return fail("INVALID", "Fatura numarası 3 harf/rakam ve 13 rakamdan oluşmalı (16 karakter).");
      }
      action = { type: "UPDATE_ORDER_STATUS", ...base, status: "Invoiced", invoiceNumber, lines: known };
      break;
    }
    case "CARGO_PROVIDER":
      if (!Object.hasOwn(CARGO_PROVIDERS[marketplace] ?? {}, request.cargoProvider)) {
        return fail("INVALID", "Kargo firması bu pazaryerinin listesinde yok.");
      }
      action = { type: "CHANGE_CARGO_PROVIDER", ...base, cargoProvider: request.cargoProvider };
      break;
    case "INVOICE_LINK": {
      const url = request.url.trim();
      const invoiceNumber = request.invoiceNumber?.trim() || undefined;
      if (!url.startsWith("https://")) return fail("INVALID", "Fatura linki https:// ile başlamalı.");
      if (marketplace === "n11" && (!N11_INVOICE_URL.test(url) || url.length > N11_INVOICE_URL_MAX)) {
        return fail("INVALID", "n11 fatura linki .pdf, .png ya da .jpeg ile bitmeli.");
      }
      if (marketplace === "trendyol" && invoiceNumber && !TRENDYOL_INVOICE_NUMBER.test(invoiceNumber)) {
        return fail("INVALID", "Fatura numarası 3 harf/rakam ve 13 rakamdan oluşmalı (16 karakter).");
      }
      action = { type: "SEND_INVOICE_LINK", ...base, url, invoiceNumber, invoiceDate: request.invoiceDate };
      break;
    }
    case "CANCEL_LINES": {
      const chosen = known.filter((l) => request.lineIds.includes(l.lineId));
      if (chosen.length === 0 || chosen.length !== new Set(request.lineIds).size) {
        return fail("INVALID", "İptal edilecek satırlar bu siparişte yok.");
      }
      action = { type: "CANCEL_ORDER_LINES", ...base, lines: chosen, reason: request.reason };
      break;
    }
  }
  // One waiting item per order and operation, so a double click can't queue two invoices or cancels.
  const waiting = await db
    .select({ payload: pendingActions.payload })
    .from(pendingActions)
    .where(
      and(
        eq(pendingActions.tenantId, ctx.tenantId),
        eq(pendingActions.accountId, accountId),
        eq(pendingActions.status, "PENDING"),
        eq(pendingActions.actionType, action.type),
      ),
    );
  if (waiting.some((w) => (w.payload as { externalId?: string }).externalId === externalId)) {
    return fail("ALREADY_QUEUED", "Bu sipariş için aynı işlem zaten onay bekliyor.");
  }
  const submitted = await submitAction(
    db,
    { tenantId: ctx.tenantId, userId: ctx.userId, accountId, marketplace },
    action,
    resolve,
  );
  return { ok: true, outcome: submitted.outcome, action: submitted.action };
}

async function firstAccountId(db: AnyDb, tenantId: string, marketplace: string): Promise<string | null> {
  const [row] = await db
    .select({ id: marketplaceAccounts.id })
    .from(marketplaceAccounts)
    .where(and(eq(marketplaceAccounts.tenantId, tenantId), eq(marketplaceAccounts.marketplace, marketplace)))
    .limit(1);
  return row?.id ?? null;
}
