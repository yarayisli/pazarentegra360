import { amazonPlatform } from "./amazon/platform";
import { hepsiburadaPlatform } from "./hepsiburada/platform";
import { idefixPlatform } from "./idefix/platform";
import { ikasPlatform } from "./ikas/platform";
import { n11Platform } from "./n11/platform";
import type { PlatformDefinition } from "./platform";
import { trendyolPlatform } from "./trendyol/platform";

export type { PlatformDefinition, PlatformField } from "./platform";

// Every platform the panel knows (ADR 0022). A new platform is one more entry here.
export const PLATFORMS: readonly PlatformDefinition[] = [
  trendyolPlatform,
  hepsiburadaPlatform,
  n11Platform,
  amazonPlatform,
  idefixPlatform,
  ikasPlatform,
];

const BY_CODE = new Map(PLATFORMS.map((p) => [p.code, p]));

export const platformOf = (code: string): PlatformDefinition | undefined => BY_CODE.get(code);

export const isPlatformCode = (v: unknown): v is string => typeof v === "string" && platformOf(v) !== undefined;

export const platformName = (code: string) => platformOf(code)?.name ?? code;

/** Platforms with a real adapter. */
export const hasAdapter = (code: string) => platformOf(code)?.createAdapter !== undefined;

/** Platforms whose stock and price writes are verified against the official docs. */
export const canWriteStockPrice = (code: string) => platformOf(code)?.stockPriceWritable === true;

export const supports = (code: string, method: PlatformDefinition["capabilities"][number]) =>
  platformOf(code)?.capabilities.includes(method) === true;
