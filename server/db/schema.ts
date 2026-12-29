import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const id = () => uuid("id").primaryKey().defaultRandom();
const tenantId = () =>
  uuid("tenant_id")
    .notNull()
    .references(() => tenants.id, { onDelete: "cascade" });
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const money = (name: string) => numeric(name, { precision: 12, scale: 2 });

export const tenants = pgTable("tenants", {
  id: id(),
  name: text("name").notNull(),
  // Safety brake (ADR 0015): price drops larger than this percentage need human approval.
  priceDropThresholdPct: integer("price_drop_threshold_pct").notNull().default(30),
  createdAt: createdAt(),
});

export const users = pgTable(
  "users",
  {
    id: id(),
    tenantId: tenantId(),
    email: text("email").notNull(),
    // scrypt hash (see server/services/auth.ts); null for seeded users that cannot log in.
    passwordHash: text("password_hash"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("users_email_uq").on(t.email)],
);

// Server-side login sessions. Only a SHA-256 digest of the cookie token is stored.
export const sessions = pgTable(
  "sessions",
  {
    id: id(),
    tenantId: tenantId(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("sessions_token_hash_uq").on(t.tokenHash)],
);

export const marketplaceAccounts = pgTable(
  "marketplace_accounts",
  {
    id: id(),
    tenantId: tenantId(),
    marketplace: text("marketplace").notNull(), // MarketplaceType
    storeName: text("store_name").notNull(),
    // Encrypted by #9; never store plaintext credentials here.
    encryptedCredentials: text("encrypted_credentials"),
    status: text("status").notNull().default("DISCONNECTED"),
    // Catalog sync bookkeeping. The first order sync is a baseline and does not move stock.
    lastProductSyncAt: timestamp("last_product_sync_at", { withTimezone: true }),
    lastOrderSyncAt: timestamp("last_order_sync_at", { withTimezone: true }),
    lastSyncError: text("last_sync_error"),
    createdAt: createdAt(),
  },
  (t) => [index("marketplace_accounts_tenant_idx").on(t.tenantId)],
);

export const products = pgTable(
  "products",
  {
    id: id(),
    tenantId: tenantId(),
    name: text("name").notNull(),
    barcode: text("barcode").notNull(),
    sku: text("sku").notNull(),
    category: text("category"),
    brand: text("brand"),
    imageUrl: text("image_url"),
    totalStock: integer("total_stock").notNull().default(0),
    reservedStock: integer("reserved_stock").notNull().default(0),
    // Master stock changed and not every channel has it yet; catalog sync retries until done.
    stockPushDue: boolean("stock_push_due").notNull().default(false),
    buyingPrice: money("buying_price"),
    basePrice: money("base_price"),
    vatRate: integer("vat_rate"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("products_tenant_barcode_uq").on(t.tenantId, t.barcode)],
);

export const productChannelListings = pgTable(
  "product_channel_listings",
  {
    id: id(),
    tenantId: tenantId(),
    productId: uuid("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    marketplace: text("marketplace").notNull(),
    active: boolean("active").notNull().default(true),
    price: money("price"),
    stock: integer("stock").notNull().default(0),
    commissionRate: numeric("commission_rate", { precision: 5, scale: 2 }),
    lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
    // Channel identifiers filled by catalog sync; n11/Hepsiburada write by merchantSku.
    externalId: text("external_id"),
    merchantSku: text("merchant_sku"),
    listPrice: money("list_price"),
  },
  (t) => [uniqueIndex("listings_product_marketplace_uq").on(t.productId, t.marketplace)],
);

export const orders = pgTable(
  "orders",
  {
    id: id(),
    tenantId: tenantId(),
    marketplace: text("marketplace").notNull(),
    externalId: bigint("external_id", { mode: "number" }).notNull(), // shipment package id
    orderNumber: text("order_number").notNull(),
    packetNumber: text("packet_number"),
    packageStatus: text("package_status").notNull(), // PackageStatus
    customerFirstName: text("customer_first_name"),
    customerLastName: text("customer_last_name"),
    customerEmail: text("customer_email"),
    grossAmount: money("gross_amount"),
    totalDiscount: money("total_discount"),
    totalPrice: money("total_price"),
    cargoProviderName: text("cargo_provider_name"),
    cargoTrackingNumber: text("cargo_tracking_number"),
    cargoBarcode: text("cargo_barcode"),
    fastDelivery: boolean("fast_delivery").notNull().default(false),
    // True when catalog sync took this order's quantities from master stock (given back on cancel).
    stockApplied: boolean("stock_applied").notNull().default(false),
    invoiceNumber: text("invoice_number"),
    // Invoice link the seller sent through the panel (ADR 0021).
    invoiceLink: text("invoice_link"),
    // The account the order came from; null for orders stored before ADR 0021.
    accountId: uuid("account_id").references(() => marketplaceAccounts.id, { onDelete: "set null" }),
    shipmentAddress: jsonb("shipment_address"),
    invoiceAddress: jsonb("invoice_address"),
    orderDate: timestamp("order_date", { withTimezone: true }).notNull(),
    agreedDeliveryDate: timestamp("agreed_delivery_date", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("orders_tenant_marketplace_external_uq").on(t.tenantId, t.marketplace, t.externalId),
    index("orders_tenant_status_idx").on(t.tenantId, t.packageStatus),
  ],
);

export const orderLines = pgTable("order_lines", {
  id: id(),
  tenantId: tenantId(),
  orderId: uuid("order_id")
    .notNull()
    .references(() => orders.id, { onDelete: "cascade" }),
  lineId: bigint("line_id", { mode: "number" }),
  productName: text("product_name").notNull(),
  barcode: text("barcode"),
  merchantSku: text("merchant_sku"),
  quantity: integer("quantity").notNull(),
  price: money("price").notNull(),
  vatBaseAmount: money("vat_base_amount"),
  // Percent, when the order API gives it (n11: effective rate after campaign discount).
  commissionRate: numeric("commission_rate", { precision: 6, scale: 2 }),
  currencyCode: text("currency_code").notNull().default("TRY"),
  imageUrl: text("image_url"),
});

// Append-only: the application only inserts into this table.
export const orderEvents = pgTable(
  "order_events",
  {
    id: id(),
    tenantId: tenantId(),
    orderId: uuid("order_id").references(() => orders.id, { onDelete: "set null" }),
    // Marketplace package id; lets events exist before the order row does.
    orderExternalId: bigint("order_external_id", { mode: "number" }),
    orderNumber: text("order_number").notNull(),
    marketplace: text("marketplace").notNull(),
    fromStatus: text("from_status").notNull(),
    toStatus: text("to_status").notNull(),
    eventSource: text("event_source").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    description: text("description").notNull(),
    operatorName: text("operator_name"),
    payloadSnapshot: jsonb("payload_snapshot"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("order_events_tenant_idem_uq").on(t.tenantId, t.idempotencyKey),
    index("order_events_tenant_external_idx").on(t.tenantId, t.orderExternalId),
  ],
);

export const webhookLogs = pgTable(
  "webhook_logs",
  {
    id: id(),
    tenantId: tenantId(),
    marketplace: text("marketplace").notNull(),
    eventType: text("event_type").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull(), // SUCCESS | DUPLICATE_IGNORED | FAILED
    processingTimeMs: integer("processing_time_ms").notNull().default(0),
    orderNumber: text("order_number"),
    payload: jsonb("payload"),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("webhook_logs_tenant_idx").on(t.tenantId, t.receivedAt)],
);

// Outbound actions held by the safety brake until a human decides (ADR 0015).
export const pendingActions = pgTable(
  "pending_actions",
  {
    id: id(),
    tenantId: tenantId(),
    accountId: uuid("account_id").references(() => marketplaceAccounts.id, { onDelete: "set null" }),
    marketplace: text("marketplace").notNull(),
    actionType: text("action_type").notNull(), // UPDATE_STOCK_PRICE | UPDATE_ORDER_STATUS | ANSWER_QUESTION
    payload: jsonb("payload").notNull(),
    riskReason: text("risk_reason").notNull(),
    status: text("status").notNull().default("PENDING"), // PENDING | APPROVED | REJECTED | EXPIRED | EXECUTED | FAILED
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    decidedBy: uuid("decided_by").references(() => users.id, { onDelete: "set null" }),
    error: text("error"),
    createdAt: createdAt(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    executedAt: timestamp("executed_at", { withTimezone: true }),
  },
  (t) => [index("pending_actions_tenant_status_idx").on(t.tenantId, t.status, t.createdAt)],
);

// Customer product questions read from the marketplaces (ADR 0020). Answers go out only through
// the safety brake (ANSWER_QUESTION always waits for a human), never automatically.
export const marketplaceQuestions = pgTable(
  "marketplace_questions",
  {
    id: id(),
    tenantId: tenantId(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => marketplaceAccounts.id, { onDelete: "cascade" }),
    marketplace: text("marketplace").notNull(),
    externalId: text("external_id").notNull(),
    text: text("text").notNull(),
    productId: uuid("product_id").references(() => products.id, { onDelete: "set null" }),
    productExternalId: text("product_external_id"),
    productName: text("product_name"),
    customerName: text("customer_name"),
    status: text("status").notNull(), // WAITING | ANSWERED | CLOSED
    answer: text("answer"),
    // When the customer asked; marketplaces that give no date get the first time we saw it.
    askedAt: timestamp("asked_at", { withTimezone: true }).notNull(),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    // The approval-queue item holding the seller's answer, while it waits or after it ran.
    pendingActionId: uuid("pending_action_id").references(() => pendingActions.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("questions_account_external_uq").on(t.accountId, t.externalId),
    index("questions_tenant_status_idx").on(t.tenantId, t.status, t.askedAt),
  ],
);

// Returns (claims) read from the marketplaces (ADR 0021). Approving one refunds the customer, so it
// always waits for a human; the seller chooses whether the approved items go back into stock.
export const marketplaceClaims = pgTable(
  "marketplace_claims",
  {
    id: id(),
    tenantId: tenantId(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => marketplaceAccounts.id, { onDelete: "cascade" }),
    marketplace: text("marketplace").notNull(),
    externalId: text("external_id").notNull(),
    orderNumber: text("order_number").notNull(),
    status: text("status").notNull(), // WAITING | ACCEPTED | REJECTED | CANCELLED | OTHER
    rawStatus: text("raw_status").notNull(),
    reason: text("reason"),
    // MarketplaceClaimLine[] (no customer data).
    lines: jsonb("lines").notNull(),
    claimedAt: timestamp("claimed_at", { withTimezone: true }).notNull(),
    pendingActionId: uuid("pending_action_id").references(() => pendingActions.id, { onDelete: "set null" }),
    // Set once the approved items were added back to master stock; never twice.
    restockedAt: timestamp("restocked_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("claims_account_external_uq").on(t.accountId, t.externalId),
    index("claims_tenant_status_idx").on(t.tenantId, t.status, t.claimedAt),
  ],
);

// Money the marketplace paid or charged, as its statement shows it (ADR 0021). Read only.
export const settlementEntries = pgTable(
  "settlement_entries",
  {
    id: id(),
    tenantId: tenantId(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => marketplaceAccounts.id, { onDelete: "cascade" }),
    marketplace: text("marketplace").notNull(),
    externalId: text("external_id").notNull(),
    kind: text("kind").notNull(), // SettlementKind
    rawType: text("raw_type").notNull(),
    orderNumber: text("order_number"),
    packageExternalId: text("package_external_id"),
    barcode: text("barcode"),
    description: text("description"),
    amount: money("amount").notNull(), // signed: + to the seller, - charged
    commissionRate: numeric("commission_rate", { precision: 6, scale: 2 }),
    commissionAmount: money("commission_amount"),
    sellerRevenue: money("seller_revenue"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("settlements_account_kind_external_uq").on(t.accountId, t.kind, t.externalId),
    index("settlements_tenant_order_idx").on(t.tenantId, t.orderNumber),
  ],
);

// What the seller agreed with each marketplace, to flag deductions above it (ADR 0021).
export const deductionExpectations = pgTable(
  "deduction_expectations",
  {
    id: id(),
    tenantId: tenantId(),
    marketplace: text("marketplace").notNull(),
    commissionRate: numeric("commission_rate", { precision: 6, scale: 2 }),
    cargoFee: money("cargo_fee"),
    tolerance: money("tolerance").notNull().default("1"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("expectations_tenant_marketplace_uq").on(t.tenantId, t.marketplace)],
);

// Who changed what, per tenant (ADR 0016). Never holds secret values.
export const auditLogs = pgTable(
  "audit_logs",
  {
    id: id(),
    tenantId: tenantId(),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    summary: text("summary").notNull().default(""),
    ip: text("ip"),
    createdAt: createdAt(),
  },
  (t) => [index("audit_logs_tenant_created_idx").on(t.tenantId, t.createdAt)],
);
