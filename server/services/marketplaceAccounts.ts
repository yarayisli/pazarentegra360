import { and, eq } from "drizzle-orm";
import type { AnyDb } from "../db/seed";
import { marketplaceAccounts } from "../db/schema";
import { isPlatformCode, platformOf, PLATFORMS } from "../integrations/platforms";
import { decryptJson, encryptJson } from "./crypto";

export type Marketplace = string;
export type AccountConfig = Record<string, string | boolean>;

export const MASK = "••••";

// Fields come from each platform's definition (ADR 0022): only those are ever read from a request
// or stored, so unknown keys (e.g. "__proto__") are dropped.
const fieldsOf = (marketplace: string) => platformOf(marketplace)?.fields ?? [];

/** Every platform's non-secret field keys; secrets are masked in responses. */
const PUBLIC_FIELDS = new Set(PLATFORMS.flatMap((p) => p.fields.filter((f) => !f.secret).map((f) => f.key)));

export const isMarketplace = (v: unknown): v is Marketplace => isPlatformCode(v);

export function sanitizeConfig(marketplace: Marketplace, input: unknown): AccountConfig {
  if (typeof input !== "object" || input === null) return {};
  const source = input as Record<string, unknown>;
  const entries: [string, string | boolean][] = [];
  for (const field of fieldsOf(marketplace)) {
    const v = Object.hasOwn(source, field.key) ? source[field.key] : undefined;
    if (field.type === "boolean" ? typeof v === "boolean" : typeof v === "string")
      entries.push([field.key, v as string | boolean]);
  }
  return Object.fromEntries(entries);
}

export function maskValue(v: string): string {
  return v.length > 4 ? `${MASK}${v.slice(-4)}` : MASK;
}

export function maskConfig(config: AccountConfig): AccountConfig {
  return Object.fromEntries(
    Object.entries(config).map(([k, v]) => [
      k,
      typeof v === "string" && v !== "" && !PUBLIC_FIELDS.has(k) ? maskValue(v) : v,
    ]),
  );
}

// On update, masked or empty secret values mean "keep what is stored".
export function mergeConfig(existing: AccountConfig, incoming: AccountConfig): AccountConfig {
  const kept = Object.entries(incoming).filter(
    ([k, v]) => !(typeof v === "string" && !PUBLIC_FIELDS.has(k) && (v === "" || v.startsWith(MASK))),
  );
  return { ...existing, ...Object.fromEntries(kept) };
}

export function missingFields(marketplace: Marketplace, config: AccountConfig): string[] {
  return fieldsOf(marketplace)
    .filter((f) => f.required)
    .map((f) => f.key)
    .filter((f) => typeof config[f] !== "string" || config[f] === "");
}

export interface AccountView {
  id: string;
  marketplace: string;
  storeName: string;
  status: string;
  config: AccountConfig;
}

type Row = typeof marketplaceAccounts.$inferSelect;

function toView(row: Row): AccountView {
  const config = row.encryptedCredentials
    ? sanitizeConfig(row.marketplace as Marketplace, decryptJson(row.encryptedCredentials))
    : {};
  return {
    id: row.id,
    marketplace: row.marketplace,
    storeName: row.storeName,
    status: row.status,
    config: maskConfig(config),
  };
}

const storeNameOf = (marketplace: string, config: AccountConfig) =>
  typeof config.storeName === "string" && config.storeName ? config.storeName : marketplace;

export async function listAccounts(db: AnyDb, tenantId: string): Promise<AccountView[]> {
  const rows = await db.select().from(marketplaceAccounts).where(eq(marketplaceAccounts.tenantId, tenantId));
  return rows.map(toView);
}

export async function createAccount(db: AnyDb, tenantId: string, marketplace: Marketplace, config: AccountConfig) {
  const [row] = await db
    .insert(marketplaceAccounts)
    .values({
      tenantId,
      marketplace,
      storeName: storeNameOf(marketplace, config),
      encryptedCredentials: encryptJson(config),
    })
    .returning();
  return toView(row);
}

async function findRow(db: AnyDb, tenantId: string, id: string): Promise<Row | undefined> {
  const [row] = await db
    .select()
    .from(marketplaceAccounts)
    .where(and(eq(marketplaceAccounts.id, id), eq(marketplaceAccounts.tenantId, tenantId)));
  return row;
}

/** Fields that decide which store (and which environment) the account talks to. */
const identityFields = (marketplace: string) => [
  ...fieldsOf(marketplace)
    .filter((f) => f.required || f.secret)
    .map((f) => f.key),
  "testMode",
  "marketplaceId",
];

export async function updateAccount(db: AnyDb, tenantId: string, id: string, rawIncoming: unknown) {
  const row = await findRow(db, tenantId, id);
  if (!row) return null;
  const marketplace = row.marketplace as Marketplace;
  const existing = row.encryptedCredentials ? sanitizeConfig(marketplace, decryptJson(row.encryptedCredentials)) : {};
  const config = mergeConfig(existing, sanitizeConfig(marketplace, rawIncoming));
  // New credentials may point at another store (or switch test/live): the account must be
  // tested again, and its next sync starts fresh so older orders don't count as new sales.
  const identityChanged = identityFields(marketplace).some((k) => (existing[k] ?? null) !== (config[k] ?? null));
  const [updated] = await db
    .update(marketplaceAccounts)
    .set({
      storeName: storeNameOf(row.marketplace, config),
      encryptedCredentials: encryptJson(config),
      ...(identityChanged
        ? { status: "DISCONNECTED", lastOrderSyncAt: null, lastProductSyncAt: null, lastSyncError: null }
        : {}),
    })
    .where(and(eq(marketplaceAccounts.id, id), eq(marketplaceAccounts.tenantId, tenantId)))
    .returning();
  return toView(updated);
}

export async function deleteAccount(db: AnyDb, tenantId: string, id: string): Promise<boolean> {
  const rows = await db
    .delete(marketplaceAccounts)
    .where(and(eq(marketplaceAccounts.id, id), eq(marketplaceAccounts.tenantId, tenantId)))
    .returning({ id: marketplaceAccounts.id });
  return rows.length > 0;
}

export interface AccountWithConfig {
  id: string;
  marketplace: Marketplace;
  storeName: string;
  status: string;
  /** Decrypted; never send this to the browser or a log. */
  config: AccountConfig;
}

const withConfig = (row: Row): AccountWithConfig | null =>
  isMarketplace(row.marketplace)
    ? {
        id: row.id,
        marketplace: row.marketplace,
        storeName: row.storeName,
        status: row.status,
        config: row.encryptedCredentials ? sanitizeConfig(row.marketplace, decryptJson(row.encryptedCredentials)) : {},
      }
    : null;

/** Account with decrypted credentials, for building an adapter. */
export async function getAccountWithConfig(db: AnyDb, tenantId: string, id: string) {
  const row = await findRow(db, tenantId, id);
  return row ? withConfig(row) : null;
}

/** Every CONNECTED account (all tenants when `tenantId` is omitted), for scheduled sync. */
export async function listConnectedAccounts(db: AnyDb, tenantId?: string) {
  const rows = await db
    .select()
    .from(marketplaceAccounts)
    .where(
      tenantId
        ? and(eq(marketplaceAccounts.status, "CONNECTED"), eq(marketplaceAccounts.tenantId, tenantId))
        : eq(marketplaceAccounts.status, "CONNECTED"),
    );
  return rows.flatMap((r) => {
    const a = withConfig(r);
    return a ? [{ ...a, tenantId: r.tenantId }] : [];
  });
}

export async function setAccountStatus(db: AnyDb, tenantId: string, id: string, status: string) {
  await db
    .update(marketplaceAccounts)
    .set({ status })
    .where(and(eq(marketplaceAccounts.id, id), eq(marketplaceAccounts.tenantId, tenantId)));
}

export type ConnectionCheck = (account: AccountWithConfig) => Promise<void>;

/**
 * Connection test: required fields first, then `check` (a real read on the marketplace,
 * see routes/marketplaceAccounts). CONNECTED only when both pass.
 */
export async function testAccount(db: AnyDb, tenantId: string, id: string, check?: ConnectionCheck) {
  const account = await getAccountWithConfig(db, tenantId, id);
  if (!account) return null;
  const missing = missingFields(account.marketplace, account.config);
  let error: unknown;
  if (missing.length === 0 && check) {
    try {
      await check(account);
    } catch (err) {
      error = err;
    }
  }
  const status = missing.length === 0 && !error ? "CONNECTED" : missing.length ? "DISCONNECTED" : "ERROR";
  await setAccountStatus(db, tenantId, id, status);
  return { status, missing, error, marketplace: account.marketplace, config: account.config };
}
