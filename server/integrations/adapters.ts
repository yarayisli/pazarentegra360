import type { AdapterConfig, AdapterDeps } from "./common";
import { createHepsiburadaAdapter } from "./hepsiburada/adapter";
import { createN11Adapter } from "./n11/adapter";
import { createAdapterRegistry } from "./registry";
import { createTrendyolAdapter } from "./trendyol/adapter";

export interface AccountAdapterContext {
  config: AdapterConfig;
}

/** Registry with the real Trendyol, Hepsiburada and n11 adapters. `deps.fetch` is mocked in tests. */
export function createMarketplaceRegistry(deps: AdapterDeps = {}) {
  const registry = createAdapterRegistry<AccountAdapterContext>();
  registry.register("trendyol", ({ config }) => createTrendyolAdapter(config, deps));
  registry.register("hepsiburada", ({ config }) => createHepsiburadaAdapter(config, deps));
  registry.register("n11", ({ config }) => createN11Adapter(config, deps));
  return registry;
}

export type MarketplaceRegistry = ReturnType<typeof createMarketplaceRegistry>;
