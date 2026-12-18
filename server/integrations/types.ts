import type { MarketplaceType, PackageStatus } from "../../src/types";

export type MarketplaceCode = Extract<MarketplaceType, "trendyol" | "hepsiburada" | "n11" | "ikas">;
export const MARKETPLACE_CODES: readonly MarketplaceCode[] = ["trendyol", "hepsiburada", "n11", "ikas"];

export type AdapterMethod =
  | "fetchOrders"
  | "fetchProducts"
  | "updateStockPrice"
  | "updateOrderStatus"
  | "fetchQuestions"
  | "answerQuestion"
  | "fetchClaims"
  | "fetchSettlements";

export const ADAPTER_METHODS: readonly AdapterMethod[] = [
  "fetchOrders",
  "fetchProducts",
  "updateStockPrice",
  "updateOrderStatus",
  "fetchQuestions",
  "answerQuestion",
  "fetchClaims",
  "fetchSettlements",
];

export interface PageRequest {
  /** Opaque cursor from a previous page's `nextCursor`. */
  cursor?: string;
  pageSize?: number;
}

export interface Page<T> {
  items: T[];
  /** Absent on the last page. */
  nextCursor?: string;
}

/** Safety brake: with `dryRun: true` a write method must change nothing. */
export interface WriteOptions {
  dryRun?: boolean;
}

export interface WriteResult {
  dryRun: boolean;
  applied: boolean;
  /** Marketplace batch/task ids for asynchronous writes (e.g. Trendyol batchRequestId, n11 task id). */
  references?: string[];
}

export interface OrdersQuery extends PageRequest {
  status?: PackageStatus;
  /** Epoch ms, inclusive. */
  from?: number;
  to?: number;
}

export interface MarketplaceOrderLine {
  barcode: string;
  merchantSku: string;
  productName: string;
  quantity: number;
  price: number;
}

export interface MarketplaceOrder {
  externalId: string;
  orderNumber: string;
  status: PackageStatus;
  currencyCode: string;
  totalPrice: number;
  lines: MarketplaceOrderLine[];
  createdAt: number;
  grossAmount?: number;
  customerFirstName?: string;
  customerLastName?: string;
  cargoProviderName?: string;
  cargoTrackingNumber?: string;
}

export interface MarketplaceProduct {
  externalId: string;
  /** May be empty on channels that do not expose barcodes (e.g. Hepsiburada listings). */
  barcode: string;
  merchantSku: string;
  title: string;
  price: number;
  /** Strike-through price, when the channel has one. */
  listPrice?: number;
  stock: number;
}

export interface MarketplaceQuestion {
  externalId: string;
  text: string;
  productBarcode?: string;
  /** The marketplace's own product id, when the question API gives one. */
  productExternalId?: string;
  productName?: string;
  /** Only set when the customer chose to show their name. */
  customerName?: string;
  /** WAITING can be answered; CLOSED can no longer be answered (expired, reported, rejected). */
  status: "WAITING" | "ANSWERED" | "CLOSED";
  answer?: string;
  createdAt: number;
}

export interface MarketplaceClaim {
  externalId: string;
  orderNumber: string;
  status: string;
  reason: string;
  createdAt: number;
}

export interface MarketplaceSettlement {
  externalId: string;
  orderNumber?: string;
  type: string;
  amount: number;
  currencyCode: string;
  date: number;
}

export interface StockPriceUpdate {
  barcode: string;
  /** Seller stock code; n11 and Hepsiburada identify listings by it. */
  merchantSku?: string;
  /** Channel listing id (e.g. Hepsiburada SKU), when known. */
  externalId?: string;
  stock?: number;
  price?: number;
  /** Strike-through price; adapters default it to `price`. */
  listPrice?: number;
}

export interface OrderStatusUpdate {
  externalId: string;
  status: PackageStatus;
  invoiceNumber?: string;
}

export interface QuestionsQuery extends PageRequest {
  /** Only questions in this state; adapters that cannot filter return every state. */
  status?: "WAITING" | "ANSWERED";
}

export interface QuestionAnswer {
  externalId: string;
  answer: string;
}

export interface MarketplaceAdapter {
  readonly code: MarketplaceCode;
  /** Methods this adapter implements; the rest throw `NotSupportedError`. */
  readonly capabilities: ReadonlySet<AdapterMethod>;
  fetchOrders(query?: OrdersQuery): Promise<Page<MarketplaceOrder>>;
  fetchProducts(query?: PageRequest): Promise<Page<MarketplaceProduct>>;
  updateStockPrice(updates: StockPriceUpdate[], options?: WriteOptions): Promise<WriteResult>;
  updateOrderStatus(update: OrderStatusUpdate, options?: WriteOptions): Promise<WriteResult>;
  fetchQuestions(query?: QuestionsQuery): Promise<Page<MarketplaceQuestion>>;
  answerQuestion(answer: QuestionAnswer, options?: WriteOptions): Promise<WriteResult>;
  fetchClaims(query?: PageRequest): Promise<Page<MarketplaceClaim>>;
  fetchSettlements(query?: PageRequest): Promise<Page<MarketplaceSettlement>>;
}

export class NotSupportedError extends Error {
  constructor(
    readonly marketplace: MarketplaceCode,
    readonly method: AdapterMethod,
  ) {
    super(`${marketplace} adaptörü ${method} işlemini desteklemiyor.`);
    this.name = "NotSupportedError";
  }
}

export class UnknownMarketplaceError extends Error {
  constructor(code: string) {
    super(`Bilinmeyen pazaryeri kodu: ${code}`);
    this.name = "UnknownMarketplaceError";
  }
}

export class AdapterNotRegisteredError extends Error {
  constructor(code: MarketplaceCode) {
    super(`${code} için adaptör henüz kayıtlı değil.`);
    this.name = "AdapterNotRegisteredError";
  }
}
