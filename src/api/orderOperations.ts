import { apiFetch } from "./client";
import type { PendingActionView } from "./pendingActions";

// Order operations, returns and the deduction audit (ADR 0021). Writes return the approval-queue
// item: EXECUTED went to the marketplace, PENDING waits in Onay Kuyruğu.

export type OrderOperationType = "PICKING" | "INVOICED" | "CARGO_PROVIDER" | "INVOICE_LINK" | "CANCEL_LINES";
export type CancelReason = "OUT_OF_STOCK" | "DEFECTIVE" | "WRONG_PRICE" | "FORCE_MAJEURE";

export interface OrderOperationsInfo {
  operations: Record<string, OrderOperationType[]>;
  cargoProviders: Record<string, { code: string; name: string }[]>;
  cancelReasons: { code: CancelReason; label: string }[];
}

export type OrderOperationBody =
  | { type: "PICKING" }
  | { type: "INVOICED"; invoiceNumber?: string }
  | { type: "CARGO_PROVIDER"; cargoProvider: string }
  | { type: "INVOICE_LINK"; url: string; invoiceNumber?: string }
  | { type: "CANCEL_LINES"; lineIds: string[]; reason: CancelReason };

export interface QueuedResult {
  outcome: "EXECUTED" | "PENDING" | "FAILED";
  action: PendingActionView;
}

export const getOrderOperations = () => apiFetch<OrderOperationsInfo & { success: true }>("/api/order-operations");

export const submitOrderOperation = (orderId: string, body: OrderOperationBody) =>
  apiFetch<QueuedResult>(`/api/orders/${encodeURIComponent(orderId)}/operations`, { method: "POST", body });

export type ClaimStatus = "WAITING" | "ACCEPTED" | "REJECTED" | "CANCELLED" | "OTHER";

export interface ClaimLine {
  lineId: string;
  barcode?: string;
  merchantSku?: string;
  productName: string;
  quantity: number;
  reason: string;
}

export interface ApiClaim {
  id: string;
  marketplace: string;
  orderNumber: string;
  status: ClaimStatus;
  rawStatus: string;
  reason: string | null;
  claimedAt: number;
  lines: ClaimLine[];
  restocked: boolean;
  awaitingApproval: boolean;
}

export const listClaims = async (status?: ClaimStatus) =>
  (await apiFetch<{ claims: ApiClaim[] }>("/api/claims", { query: { status } })).claims;

export const approveClaim = (id: string, restock: boolean) =>
  apiFetch<QueuedResult>(`/api/claims/${encodeURIComponent(id)}/approve`, { method: "POST", body: { restock } });

export interface DeductionFlag {
  code: string;
  level: "alert" | "info";
  message: string;
  amount?: number;
}

export interface OrderDeductionAudit {
  orderNumber: string;
  marketplace: string;
  orderDate: number | null;
  sale: number;
  commission: number;
  commissionRates: number[];
  expectedCommission: number | null;
  cargo: number;
  returnCargo: number;
  expectedCargo: number | null;
  sellerRevenue: number | null;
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

export interface DeductionExpectation {
  marketplace: string;
  commissionRate: number | null;
  cargoFee: number | null;
  tolerance: number;
}

export interface DeductionAudit {
  orders: OrderDeductionAudit[];
  deductions: AccountDeduction[];
  summary: { ordersChecked: number; flaggedOrders: number; commission: number; cargo: number; unexplained: number };
  coverage: Record<string, { level: "FULL" | "RATES_ONLY" | "NONE"; note: string }>;
  expectations: DeductionExpectation[];
}

export const getDeductionAudit = () => apiFetch<DeductionAudit & { success: true }>("/api/deductions/audit");

export const saveDeductionExpectation = (e: DeductionExpectation) =>
  apiFetch<{ expectations: DeductionExpectation[] }>("/api/deductions/expectations", { method: "PUT", body: e });

/** One Turkish sentence for what happened to a queued write. */
export function describeQueued(r: QueuedResult): string {
  if (r.outcome === "EXECUTED") return "Pazaryerine gönderildi.";
  if (r.outcome === "PENDING") return "Onay Kuyruğu'na eklendi. Onayladığınızda pazaryerine gönderilir.";
  return `Pazaryeri işlemi kabul etmedi: ${r.action.error ?? "neden belirtilmedi"}`;
}
