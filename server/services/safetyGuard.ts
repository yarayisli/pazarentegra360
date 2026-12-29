import type { CancelReason, OrderLineRef, StockPriceUpdate } from "../integrations/types";
import type { PackageStatus } from "../../src/types";

// Pure risk rules for outbound marketplace writes (ADR 0015). No I/O here.

export const DEFAULT_PRICE_DROP_THRESHOLD_PCT = 30;

export interface StockPriceItem extends StockPriceUpdate {
  /** Price currently on the marketplace; without it a price change cannot be judged. */
  currentPrice?: number;
  /**
   * Set when a panel edit lowered master stock to 0: a rejection puts master stock back from
   * `from` to `to`, if nothing changed it since. Never sent to the marketplace.
   */
  revert?: { productId: string; from: number; to: number };
}

export type OutboundAction =
  | { type: "UPDATE_STOCK_PRICE"; updates: StockPriceItem[] }
  | {
      type: "UPDATE_ORDER_STATUS";
      externalId: string;
      orderNumber: string;
      status: PackageStatus;
      invoiceNumber?: string;
      lines?: OrderLineRef[];
    }
  | { type: "ANSWER_QUESTION"; externalId: string; answer: string }
  | { type: "CHANGE_CARGO_PROVIDER"; externalId: string; orderNumber: string; cargoProvider: string }
  | {
      type: "SEND_INVOICE_LINK";
      externalId: string;
      orderNumber: string;
      url: string;
      invoiceNumber?: string;
      invoiceDate?: number;
    }
  | { type: "CANCEL_ORDER_LINES"; externalId: string; orderNumber: string; lines: OrderLineRef[]; reason: CancelReason }
  | {
      type: "APPROVE_CLAIM";
      externalId: string;
      orderNumber: string;
      lineIds: string[];
      /** Add the returned items back to master stock once the marketplace accepts the approval. */
      restock: boolean;
    };

export type GuardDecision = { decision: "ALLOW" } | { decision: "REQUIRE_APPROVAL"; reason: string };

export interface GuardOptions {
  priceDropThresholdPct?: number;
}

export function evaluateAction(action: OutboundAction, opts: GuardOptions = {}): GuardDecision {
  const threshold = opts.priceDropThresholdPct ?? DEFAULT_PRICE_DROP_THRESHOLD_PCT;
  switch (action.type) {
    case "UPDATE_STOCK_PRICE": {
      const reasons: string[] = [];
      for (const u of action.updates) {
        if (u.stock === 0) reasons.push(`${u.barcode}: stok sıfırlanıyor`);
        if (u.price === undefined) continue;
        if (u.currentPrice === undefined || u.currentPrice <= 0) {
          reasons.push(`${u.barcode}: mevcut fiyat bilinmiyor`);
        } else if (u.price < u.currentPrice) {
          const drop = ((u.currentPrice - u.price) / u.currentPrice) * 100;
          if (drop > threshold) reasons.push(`${u.barcode}: fiyat %${drop.toFixed(1)} düşüyor (eşik %${threshold})`);
        }
      }
      return reasons.length > 0 ? { decision: "REQUIRE_APPROVAL", reason: reasons.join("; ") } : { decision: "ALLOW" };
    }
    case "UPDATE_ORDER_STATUS":
      return action.status === "Cancelled"
        ? { decision: "REQUIRE_APPROVAL", reason: `Sipariş iptali: ${action.orderNumber}` }
        : { decision: "ALLOW" };
    case "ANSWER_QUESTION":
      return { decision: "REQUIRE_APPROVAL", reason: "Müşteriye mesaj gönderimi" };
    case "CHANGE_CARGO_PROVIDER":
      return { decision: "ALLOW" };
    case "SEND_INVOICE_LINK":
      return { decision: "REQUIRE_APPROVAL", reason: `Müşteriye fatura gönderimi: ${action.orderNumber}` };
    case "CANCEL_ORDER_LINES":
      return { decision: "REQUIRE_APPROVAL", reason: `Sipariş ürünü iptali: ${action.orderNumber}` };
    case "APPROVE_CLAIM":
      return { decision: "REQUIRE_APPROVAL", reason: `İade onayı (müşteriye para iadesi): ${action.orderNumber}` };
  }
}
