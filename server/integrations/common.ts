import type { HttpClientOptions } from "./http";
import { NotSupportedError, type AdapterMethod, type MarketplaceAdapter, type MarketplaceCode } from "./types";

/** Injection points shared by every real adapter (tests pass a fake `fetch`). */
export type AdapterDeps = Pick<HttpClientOptions, "fetch" | "sleep" | "now" | "log">;

/** Decrypted account config as stored by marketplaceAccounts service. */
export type AdapterConfig = Record<string, string | boolean | undefined>;

export class AdapterConfigError extends Error {
  constructor(
    readonly marketplace: MarketplaceCode,
    readonly missing: string[],
  ) {
    super(`${marketplace} hesabında eksik alanlar: ${missing.join(", ")}`);
    this.name = "AdapterConfigError";
  }
}

/** Reads required string fields from the config or throws `AdapterConfigError`. */
export function requireFields<K extends string>(
  marketplace: MarketplaceCode,
  config: AdapterConfig,
  fields: readonly K[],
): Record<K, string> {
  const missing = fields.filter((f) => typeof config[f] !== "string" || String(config[f]).trim() === "");
  if (missing.length) throw new AdapterConfigError(marketplace, missing);
  return Object.fromEntries(fields.map((f) => [f, String(config[f]).trim()])) as Record<K, string>;
}

export const basicAuth = (user: string, password: string) =>
  `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;

export function clamp(n: number | undefined, min: number, max: number, fallback: number): number {
  if (n === undefined || !Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/** Cursor for zero-based page APIs: the page number as a string. */
export const pageOf = (cursor?: string) => {
  const n = cursor ? Number(cursor) : 0;
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
};

export function num(v: unknown, fallback = 0): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  if (v && typeof v === "object" && "amount" in v) return num((v as { amount: unknown }).amount, fallback);
  return fallback;
}

export const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");

export const asRecord = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

export const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Rounds money to 2 decimals (n11 rejects more). */
export const money = (n: number) => Math.round(n * 100) / 100;

/** Splits a full name into first / last (last word is the surname). */
export function splitName(full: string): { first: string; last: string } {
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return { first: parts[0] ?? "", last: "" };
  return { first: parts.slice(0, -1).join(" "), last: parts[parts.length - 1] };
}

/** Builds the methods an adapter does not implement so they throw `NotSupportedError`. */
export function unsupported(
  code: MarketplaceCode,
  methods: AdapterMethod[],
): Partial<Record<AdapterMethod, () => Promise<never>>> {
  return Object.fromEntries(
    methods.map((m) => [
      m,
      async () => {
        throw new NotSupportedError(code, m);
      },
    ]),
  );
}

export type AdapterWithoutUnsupported = Omit<MarketplaceAdapter, AdapterMethod> &
  Partial<Pick<MarketplaceAdapter, AdapterMethod>>;
