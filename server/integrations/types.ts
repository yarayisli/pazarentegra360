import type { PackageStatus } from "../../src/types";

/** Platform code (`trendyol`, `idefix`, ...). The list of platforms lives in `platforms.ts` (ADR 0022). */
export type MarketplaceCode = string;

/** Order operations a seller can run from the panel (ADR 0021). */
export type OrderOperation = "PICKING" | "INVOICED" | "CARGO_PROVIDER" | "INVOICE_LINK" | "CANCEL_LINES";

export type AdapterMethod =
  | "fetchOrders"
  | "fetchProducts"
  | "updateStockPrice"
  | "updateOrderStatus"
  | "fetchQuestions"
  | "answerQuestion"
  | "fetchClaims"
  | "fetchSettlements"
  | "changeCargoProvider"
  | "sendInvoiceLink"
  | "cancelOrderLines"
  | "approveClaim";

export const ADAPTER_METHODS: readonly AdapterMethod[] = [
  "fetchOrders",
  "fetchProducts",
  "updateStockPrice",
  "updateOrderStatus",
  "fetchQuestions",
  "answerQuestion",
  "fetchClaims",
  "fetchSettlements",
  "changeCargoProvider",
  "sendInvoiceLink",
  "cancelOrderLines",
  "approveClaim",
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
  /** The marketplace's own order line id (Trendyol lineId, n11 orderLineId); needed for status and cancel calls. */
  lineId?: string;
  barcode: string;
  merchantSku: string;
  productName: string;
  quantity: number;
  price: number;
  /** Commission rate in percent, when the order API gives one (n11: commissionRate minus campaign discount). */
  commissionRate?: number;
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

export type ClaimStatus = "WAITING" | "ACCEPTED" | "REJECTED" | "CANCELLED" | "OTHER";

export interface MarketplaceClaimLine {
  /** Id the marketplace needs to approve this line (Trendyol claim item id; n11 has one id per claim). */
  lineId: string;
  barcode?: string;
  merchantSku?: string;
  productExternalId?: string;
  productName: string;
  quantity: number;
  reason: string;
}

export interface MarketplaceClaim {
  externalId: string;
  orderNumber: string;
  /** WAITING claims can be approved by the seller. */
  status: ClaimStatus;
  /** The marketplace's own status name, shown to the seller. */
  rawStatus: string;
  reason: string;
  createdAt: number;
  lines: MarketplaceClaimLine[];
}

export interface ClaimsQuery extends PageRequest {
  /** Epoch ms, inclusive. */
  from?: number;
  to?: number;
}

export interface ClaimApproval {
  externalId: string;
  lineIds: string[];
}

/** SALE/RETURN/DISCOUNT/COUPON come per order line; DEDUCTION is an invoice the marketplace issued; CARGO is one parcel of a cargo invoice. */
export type SettlementKind = "SALE" | "RETURN" | "DISCOUNT" | "COUPON" | "DEDUCTION" | "CARGO" | "OTHER";

export interface MarketplaceSettlement {
  externalId: string;
  kind: SettlementKind;
  /** The marketplace's own transaction type, shown to the seller. */
  type: string;
  orderNumber?: string;
  packageExternalId?: string;
  barcode?: string;
  description?: string;
  /** Signed: positive is money to the seller, negative is a charge. */
  amount: number;
  commissionRate?: number;
  commissionAmount?: number;
  sellerRevenue?: number;
  currencyCode: string;
  date: number;
}

export interface SettlementsQuery extends PageRequest {
  /** Epoch ms; defaults to the last 15 days. Adapters may limit the range (Trendyol: 15 days). */
  from?: number;
  to?: number;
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

export interface OrderLineRef {
  lineId: string;
  quantity: number;
}

export interface OrderStatusUpdate {
  externalId: string;
  status: PackageStatus;
  invoiceNumber?: string;
  /** The package's lines; Trendyol and n11 update packages line by line. */
  lines?: OrderLineRef[];
}

export interface CargoProviderChange {
  externalId: string;
  cargoProvider: string;
}

export interface InvoiceLink {
  /** Package id (Trendyol shipmentPackageId). */
  externalId: string;
  orderNumber: string;
  url: string;
  invoiceNumber?: string;
  /** Epoch ms. */
  invoiceDate?: number;
}

export type CancelReason = "OUT_OF_STOCK" | "DEFECTIVE" | "WRONG_PRICE" | "FORCE_MAJEURE";

export interface OrderLinesCancel {
  externalId: string;
  lines: OrderLineRef[];
  reason: CancelReason;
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
  fetchClaims(query?: ClaimsQuery): Promise<Page<MarketplaceClaim>>;
  fetchSettlements(query?: SettlementsQuery): Promise<Page<MarketplaceSettlement>>;
  changeCargoProvider(change: CargoProviderChange, options?: WriteOptions): Promise<WriteResult>;
  sendInvoiceLink(invoice: InvoiceLink, options?: WriteOptions): Promise<WriteResult>;
  cancelOrderLines(cancel: OrderLinesCancel, options?: WriteOptions): Promise<WriteResult>;
  approveClaim(approval: ClaimApproval, options?: WriteOptions): Promise<WriteResult>;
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
