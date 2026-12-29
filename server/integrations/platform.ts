import type { AdapterConfig, AdapterDeps } from "./common";
import type { AdapterMethod, MarketplaceAdapter, OrderOperation } from "./types";

// What the rest of the system knows about one platform (ADR 0022). Each platform folder exports one
// definition from its `platform.ts`; `platforms.ts` lists them. Adding a platform never touches the core.

export interface PlatformField {
  key: string;
  /** Turkish label shown on the connection form. */
  label: string;
  type: "text" | "boolean";
  /** Secret fields are encrypted, masked in responses and never logged. */
  secret?: boolean;
  required?: boolean;
  help?: string;
}

export type DeductionLevel = "FULL" | "RATES_ONLY" | "NONE";

export interface PlatformDefinition {
  code: string;
  name: string;
  /** A marketplace takes commission; a store is the seller's own site (ikas). */
  kind: "marketplace" | "store";
  fields: readonly PlatformField[];
  /** Real adapter. Platforms without one only get the required-fields check. */
  createAdapter?: (config: AdapterConfig, deps: AdapterDeps) => MarketplaceAdapter;
  /** Must equal the adapter's `capabilities`; a test keeps them in step. */
  capabilities: readonly AdapterMethod[];
  /** Stock and price writes are verified against the official docs. */
  stockPriceWritable: boolean;
  /** Order operations the seller can run from the panel; each needs its adapter method. */
  orderOperations: readonly OrderOperation[];
  /** Cargo company codes for CARGO_PROVIDER, code to Turkish label. */
  cargoProviders?: Readonly<Record<string, string>>;
  /** Answer length the platform accepts; questions can be answered only when set. */
  answerLimits?: { min: number; max: number };
  deductions: { level: DeductionLevel; note: string };
  /** Where the seller gets the keys, in Turkish. */
  access: string;
  /** Official integration docs. */
  docsUrl?: string;
}

export const text = (key: string, label: string, extra: Partial<PlatformField> = {}): PlatformField => ({
  key,
  label,
  type: "text",
  ...extra,
});
export const secret = (key: string, label: string): PlatformField => ({
  key,
  label,
  type: "text",
  secret: true,
  required: true,
});
export const flag = (key: string, label: string): PlatformField => ({ key, label, type: "boolean" });
export const STORE_NAME = text("storeName", "Mağaza adı (panelde görünen)");
